// SPDX-License-Identifier: GPL-2.0-only

(function (console) {
  let port = self;
  let variant;
  let arch_bits;
  let Ulong;
  let memory = null;  // Note: memory.buffer has to be re-accessed after growing the memory!
  let locks = null;
  /// Shared counter that orders console chunks across workers (see linux.js).
  let console_seq = null;
  /// Per-channel "host has data" flags for /dev/winix (indexed by channel id & 255), set by the main thread.
  let winix_ready = null;
  const text_decoder = new TextDecoder("utf-8");
  const text_encoder = new TextEncoder();

  /// A string denoting the runner name (same as Worker name), useful for debugging.
  let runner_name = "[Unknown]";

  /// SAB-backed storage for last process in switch_to (when it returns back from another task).
  let switch_to_last_task = null;

  /// The vmlinux instance, to handle boot, idle, kthreads and syscalls etc.
  let vmlinux_instance = null;

  /// The user executable (if any) to run when we're not in vmlinux.
  let user_executable = null;
  /// The user executable's bytes, kept for the JIT (winix_jit_fntype parses them), and the parsed signatures.
  let user_executable_bytes = null;
  let user_executable_signatures = null;
  let user_executable_params = null;

  /// The user executabe instance, or null. Try using the instance variable in the promise over this one if possible.
  let user_executable_instance = null;
  let user_executable_imports = null;

  /// Dynamic loading (dlopen, in guest/dl.c). winixDylink is the linker, src/dylink.js, served next to this file.
  /// user_dylink is this process's linker, made at its first use; dl_error says why the last operation failed.
  try {
    importScripts("dylink.js");
  } catch (error) {
    console.error(error);
  }
  let user_dylink = null;
  let dl_error = "";
  /// Set while wasm_load_executable() is loading a clone()'s copy of its parent's image rather than a new image.
  let loading_clone = false;

  /// Flag that a clone callback should be called instead of _start().
  let should_call_clone_callback = false;

  /// fork(). A program that calls it is built with Binaryen's Asyncify (scripts/build-packages.sh, make_forkable), so
  /// that its call stack can be written to its memory ("unwound") and rebuilt from there ("rewound"):
  /// 1. The libc's fork() calls __winix_fork(buffer), which has the program unwind into the buffer. The function that
  ///    was called to run the program then returns to run_user_entry(): all state of the program is in its memory.
  /// 2. The kernel clones the task, and its memory (mm/nommu_fork.c).
  /// 3. Parent and child, the latter in a new Worker and instance, each rewind from their own copy of the buffer, back
  ///    into __winix_fork(), which this time returns: the child's PID or an error in the parent, 0 in the child.
  /// The child finds the buffer through a marker the parent left just below its stack pointer.
  const FORK_MARKER = 0x6b726f66;  // "fork"
  const SYS_CLONE = 220;
  const SIGCHLD = 17;
  const EAGAIN = 11;
  const ENOSYS = 38;
  /// Address of the buffer while unwinding for a fork(), or 0.
  let fork_buffer = 0;
  /// What __winix_fork() returns once rewound.
  let fork_result = 0;
  /// How many calls from the host into the program are on the stack below its main one (signal handlers, and
  /// constructors). The host's own frames cannot be unwound, so fork() fails there.
  let user_nesting = 1;

  /// A messenger to synchronize with the main thread, as well as communicate how many bytes were read on the console.
  let console_read_messenger = new Int32Array(new SharedArrayBuffer(4));
  let winix_read_messenger = new Int32Array(new SharedArrayBuffer(4));

  /// An exception type used to abort part of execution (useful for collapsing the call stack of user code).
  class Trap extends Error {
    constructor(kind) {
      super("This exception should be ignored. It is part of Linux/Wasm host glue.");
      Error.captureStackTrace && Error.captureStackTrace(this, Trap);
      this.name = "Trap";
      this.kind = kind;
    }
  }

  const log = (message) => {
    port.postMessage({
      method: "log",
      message: "[Runner " + runner_name + "]: " + message,
    });
  };

  /// Get a JS string object from a (nul-terminated) C-string in a Uint8Array.
  const get_cstring = (memory, index) => {
    const memory_u8 = new Uint8Array(memory.buffer);
    let end;
    for (end = index; memory_u8[end]; ++end); // Find terminating nul-character.
    return text_decoder.decode(memory_u8.slice(index, end));
  };

  const lock_notify = (lock, count) => {
    Atomics.store(locks._memory, locks[lock], 1);
    Atomics.notify(locks._memory, locks[lock], count || 1);
  };

  /// Waits here check the value again when woken. Whoever answers stores a value, then notifies, and the waiter may see
  /// the value before that: it goes on, and the late notification then wakes its next wait, which has no answer yet.
  /// (A guest read saw this as the end of the file, and two tasks could have run on one CPU at once.)
  const lock_wait = (lock) => {
    while (Atomics.exchange(locks._memory, locks[lock], 0) === 0) {
      Atomics.wait(locks._memory, locks[lock], 0);
    }
  };

  const serialize_me = () => {
    // Wait for some other task or CPU to wake us up.
    lock_wait("serialize");
    return switch_to_last_task[0];  // last_task was written by the caller just prior to waking.
  };

  /// Callbacks from within Linux/Wasm out to our host code (cpu is not neccessarily ours).
  const host_callbacks = {
    /// Start secondary CPU.
    wasm_start_cpu: (cpu, idle_task) => {
      // New web workers cannot be spawned from within a Worker in most browsers. It can currently not be spawned from
      // within a SharedWorker in any browser. Do it on the main thread instead.
      port.postMessage({ method: "start_secondary", cpu: cpu, idle_task: idle_task });
    },

    /// Stop secondary CPU (rather abruptly).
    wasm_stop_cpu: (cpu) => {
      port.postMessage({ method: "stop_secondary", cpu: cpu });
    },

    /// Creation of tasks on our end. Runs them too.
    wasm_create_and_run_task: (prev_task, new_task, name, bin_start, bin_end, data_start, table_start) => {
      // Tell main to create the new task, and then run it for the first time!
      port.postMessage({
        method: "create_and_run_task",
        prev_task: prev_task,
        new_task: new_task,
        name: get_cstring(memory, name),

        // For user tasks, there is user code to load first before trying to run it.
        user_executable: bin_start ? {
          bin_start: bin_start,
          bin_end: bin_end,
          data_start: data_start,
          table_start: table_start,
        } : null,
      });

      // Serialize this (old) task.
      return serialize_me();
    },

    /// Remove a task created by wasm_create_and_run_task().
    wasm_release_task: (dead_task) => {
      port.postMessage({
        method: "release_task",
        dead_task: dead_task,
      });
    },

    /// Serialization of tasks (idle tasks and before SMP is started).
    wasm_serialize_tasks: (prev_task, next_task) => {
      // Notify the next task that it can run again.
      port.postMessage({
        method: "serialize_tasks",
        prev_task: prev_task,
        next_task: next_task,
      });

      // Serialize this (old) task.
      return serialize_me();
    },

    /// Kernel panic. We can't proceed.
    wasm_panic: (msg) => {
      const message = "Kernel panic: " + get_cstring(memory, msg);
      console.error(message);
      log(message);

      // This will stop execution of the current task.
      throw new Trap("panic");
    },

    /// Dump a stack trace into a text buffer. (The exact format is implementation-defined and varies by browser.)
    wasm_dump_stacktrace: (stack_trace, max_size) => {
      try {
        throw new Error();
      } catch (error) {
        const memory_u8 = new Uint8Array(memory.buffer);
        const encoded = text_encoder.encode(error.stack).slice(0, max_size - 1);
        memory_u8.set(encoded, stack_trace);
        memory_u8[stack_trace + encoded.length] = 0;
      }
    },

    /// Replace the currently executing image (kthread spawning init, or user process) with a new user process image.
    wasm_load_executable: (bin_start, bin_end, data_start, table_start) => {
      user_executable_bytes = new Uint8Array(memory.buffer).slice(bin_start, bin_end);
      user_executable_signatures = null;
      user_executable = WebAssembly.compile(user_executable_bytes);
      user_executable_params = {
        data_start: data_start,
        table_start: table_start,
      };

      // We release our reference already, just to be sure. The promise chain will still have a reference until the
      // kernel exits back to userland, which will termintate the user executable with a Trap.
      user_executable_instance = null;
      user_executable_imports = null;
      fork_buffer = 0;
      user_nesting = 1;

      user_dylink = null;
      if (!loading_clone) {
        // A new image: the main thread forgets the shared objects of whichever image last had this address.
        port.postMessage({ method: "dso_reset", key: Number(data_start) });
      }
    },

    /// Handle user mode return (e.g. from syscall) that should not proceed normally. (Not called on normal returns.)
    wasm_user_mode_tail: (flow) => {
      if (flow == -1) {
        // Exec has been called and we should not return from the syscall. Trap() to collapse the call stack of the user
        // executable. When swallowed, run the new user executable that was already preloaded by wasm_load_executable().
        // This takes precedence of signal handlers or signal return - no reason to run any old user code!
        throw new Trap("reload_program");
      } else if (flow >= 1 && flow <= 3) {
        // First, handle any signal (possibly stacked). Then, handle any signal return (happens after stacked signals).
        // If exec() happens, we will slip out in the catch-else clause, ensuring the sigreturn does not proceed.
        if (flow & 1) {
          try {
            if (user_executable_instance.exports.__libc_handle_signal) {
              // Setup signal frame...
              user_executable_imports.env.__stack_pointer.value = vmlinux_instance.exports.get_user_stack_pointer();
              // __set_tls_base comes from libc's clone.S, so programs that never call clone() lack it; they are
              // single-threaded and their TLS base never changes, so there is nothing to restore.
              if (user_executable_instance.exports.__set_tls_base) {
                user_executable_instance.exports.__set_tls_base(vmlinux_instance.exports.get_user_tls_base());
              }

              ++user_nesting;
              user_executable_instance.exports.__libc_handle_signal();
              throw new Error("Wasm function __libc_handle_signal() returned (it should never return)!");
            } else {
              throw new Error("Wasm function __libc_handle_signal() not defined!");
            }
          } catch (error) {
            if (error instanceof Trap && error.kind == "signal_return") {
              --user_nesting;
              // ...restore signal frame.
              user_executable_imports.env.__stack_pointer.value = vmlinux_instance.exports.get_user_stack_pointer();
              // __set_tls_base comes from libc's clone.S, so programs that never call clone() lack it; they are
              // single-threaded and their TLS base never changes, so there is nothing to restore.
              if (user_executable_instance.exports.__set_tls_base) {
                user_executable_instance.exports.__set_tls_base(vmlinux_instance.exports.get_user_tls_base());
              }
            } else {
              // Either a genuine error, or a Trap() from exec() (signal handlers are allowed to call exec()).
              throw error;
            }
          }
        }

        if (flow & 2) {
          throw new Trap("signal_return");
        }
      } else {
        throw new Error("wasm_syscall_tail called with unknown kind");
      }
    },

    // After this line follows host callbacks used by various drivers. In the future, we may make drivers more
    // modularized and allow them to allocate certain resources, like host callbacks, IRQ numbers, even syscalls...

    // Host callbacks by the Wasm-default clocksource.

    wasm_cpu_clock_get_monotonic: () => {
      // Convert this double in ms to u64 in us.
      // Modern browsers can on good days reach 5us accuracy, given that the platform supports it.
      return BigInt(Math.round(1000 * (performance.timeOrigin + performance.now()))) * 1000n;
    },

    // Host callbacks by the Wasm-default random number generator.
    wasm_random_get_bytes: (buffer, count) => {
      if (count > 0x10000) {
        return -1;
      }

      const data = new Uint8Array(count);
      crypto.getRandomValues(data);
      new Uint8Array(memory.buffer).set(data, buffer);

      return count;
    },

    // Host callbacks used by the Wasm-default console driver.

    wasm_driver_hvc_put: (buffer, count) => {
      const memory_u8 = new Uint8Array(memory.buffer);

      // The sequence number orders chunks across workers; raw bytes are decoded (once) on the main thread.
      const seq = Atomics.add(console_seq, 0, 1);
      const data = memory_u8.slice(buffer, buffer + count);
      port.postMessage({
        method: "console_write",
        seq: seq,
        data: data,
      }, [data.buffer]);

      return count;
    },

    // Host callbacks used by the /dev/winix channel device (arch/wasm/kernel/winix.c). Binary-safe, one channel per open.

    wasm_driver_winix_put: (id, buffer, count) => {
      const data = new Uint8Array(memory.buffer).slice(buffer, buffer + count);
      port.postMessage({ method: "winix_put", id: id, data: data }, [data.buffer]);
      return count;
    },

    wasm_driver_winix_get: (id, buffer, count) => {
      // Polled by the kernel while a reader waits: skip the round trip to the main thread unless it flagged data.
      if (Atomics.load(winix_ready, id & 255) === 0) {
        return 0;
      }
      Atomics.store(winix_read_messenger, 0, -2);
      port.postMessage({ method: "winix_get", id: id, buffer: buffer, count: count, messenger: winix_read_messenger });
      while (Atomics.load(winix_read_messenger, 0) === -2) {
        Atomics.wait(winix_read_messenger, 0, -2);
      }
      return Atomics.load(winix_read_messenger, 0);
    },

    wasm_driver_winix_close: (id) => {
      port.postMessage({ method: "winix_close", id: id });
    },

    wasm_driver_hvc_get: (buffer, count) => {
      // Reset lock. Using .store() for the memory barrier.
      Atomics.store(console_read_messenger, 0, -1);

      // Tell the main thread to write any input into memory, up to count bytes.
      port.postMessage({
        method: "console_read",
        buffer: buffer,
        count: count,
        console_read_messenger: console_read_messenger,
      });

      // Wait for a response from the main thread about how many bytes were actually written, could be 0.
      while (Atomics.load(console_read_messenger, 0) === -1) {
        Atomics.wait(console_read_messenger, 0, -1);
      }
      let console_read_count = Atomics.load(console_read_messenger, 0);
      return console_read_count;
    },
  };

  /// For the JIT: maps function table index -> signature of the user executable's functions, encoded as
  /// bits 0-3 parameter count, 4-5 result count, 8+2k parameter k, 40-41 result (0 i32, 1 i64, 2 f32, 3 f64).
  const parse_user_signatures = (bytes, table_start) => {
    let o = 8;
    const u = () => { let r = 0, sh = 0, b; do { b = bytes[o++]; r += (b & 127) * 2 ** sh; sh += 7; } while (b & 128); return r; };
    const sleb = () => { let r = 0n, sh = 0n, b; do { b = bytes[o++]; r |= BigInt(b & 127) << sh; sh += 7n; } while (b & 128); if (b & 64) r -= 1n << sh; return Number(BigInt.asIntN(32, r)); };
    const code = { 0x7f: 0n, 0x7e: 1n, 0x7d: 2n, 0x7c: 3n };
    const types = [], func_types = [], table = new Map(), bodies = [], globals = {};
    let imported_funcs = 0, imported_globals = 0;
    const skip_limits = () => { const flags = u(); u(); if (flags & 1) u(); };
    while (o < bytes.length) {
      const id = bytes[o++], size = u(), end = o + size;
      if (id === 1) {
        for (let n = u(); n--;) {
          o++;  // 0x60
          const params = [], results = [];
          for (let k = u(); k--;) params.push(bytes[o++]);
          for (let k = u(); k--;) results.push(bytes[o++]);
          let sig = BigInt(params.length) | BigInt(results.length) << 4n;
          let ok = params.length < 16 && results.length < 2;
          params.forEach((t, k) => { if (!(t in code)) ok = false; else sig |= code[t] << BigInt(8 + 2 * k); });
          if (results.length) { if (!(results[0] in code)) ok = false; else sig |= code[results[0]] << 40n; }
          types.push(ok ? sig : -1n);
        }
      } else if (id === 2) {
        for (let n = u(); n--;) {
          let field = '';
          for (let k = 0; k < 2; k++) {  // module and field names (u() moves o itself)
            const n = u();
            if (k) field = String.fromCharCode(...bytes.subarray(o, o + n));
            o += n;
          }
          const kind = bytes[o++];
          if (kind === 3) globals[field] = imported_globals++;
          if (kind === 0) { func_types.push(u()); imported_funcs++; }
          else if (kind === 1) { o++; skip_limits(); }
          else if (kind === 2) skip_limits();
          else if (kind === 3) o += 2;
          else if (kind === 4) { o++; u(); }
        }
      } else if (id === 3) {
        for (let n = u(); n--;) func_types.push(u());
      } else if (id === 10) {
        for (let n = u(), k = 0; k < n; k++) {
          const size = u();
          bodies.push([o, o + size]);
          o += size;
        }
      } else if (id === 9) {
        for (let n = u(); n--;) {
          const flags = u();
          let offset = 0;
          const const_expr = () => {
            const stack = [];
            for (;;) {
              const op = bytes[o++];
              if (op === 0x0b) break;
              if (op === 0x41) stack.push(sleb());
              else if (op === 0x23) { u(); stack.push(table_start); }  // global.get __table_base
              else if (op === 0x6a) { const b = stack.pop(); stack.push(stack.pop() + b); }
              else return null;
            }
            return stack.pop();
          };
          if (flags === 0 || flags === 2) {
            if (flags === 2) u();
            offset = const_expr();
            if (flags === 2) o++;  // elemkind
            const count = u();
            for (let k = 0; k < count; k++) {
              const fn = u();
              if (offset !== null) table.set(offset + k, fn);
            }
          } else {
            o = end;  // passive/declarative or expression segments: not used for function pointers here
          }
        }
      }
      o = end;
    }
    const signatures = new Map(), body_ranges = new Map();
    for (const [index, fn] of table) {
      const t = types[func_types[fn]];
      if (t !== undefined) signatures.set(index, t);
      if (fn >= imported_funcs && bodies[fn - imported_funcs]) body_ranges.set(index, bodies[fn - imported_funcs]);
    }
    return { signatures, body_ranges, globals };
  };

  const user_signatures = () => {
    if (!user_executable_signatures) {
      try {
        user_executable_signatures = parse_user_signatures(user_executable_bytes, Number(user_executable_params.table_start));
      } catch (error) {
        log("winix_jit: cannot parse the executable: " + error);
        user_executable_signatures = { signatures: new Map(), body_ranges: new Map(), globals: {} };
      }
    }
    return user_executable_signatures;
  };

  /// Callbacks from the main thread.
  const message_callbacks = {
    init: (message) => {
      variant = message.variant;
      arch_bits = variant.startsWith("wasm32_") ? 32 : 64;
      Ulong = (arch_bits == 32) ? Number : BigInt;

      if (arch_bits == 64) {
        // Quick hack that truncates parameters to 32-bit Number, then upsamples them to BigInt. Ugly but works in practice for memories <4G.
        for (const method in host_callbacks) {
          const original = host_callbacks[method];
          host_callbacks[method] = function (...args) {
            const result = original(...args.map(Number));
            if (typeof result !== "undefined") {
              return BigInt(result);
            }
          };
        }
      }

      runner_name = message.runner_name;
      memory = message.memory;
      locks = message.locks;
      console_seq = message.console_seq;
      winix_ready = message.winix_ready;
      switch_to_last_task = message.last_task; // Only defined for tasks and CPU 0 (init task).

      if (message.user_executable) {
        // We are in a new runner that should duplicate the user executable. Happens when someone calls clone().
        loading_clone = true;
        host_callbacks.wasm_load_executable(
          message.user_executable.bin_start,
          message.user_executable.bin_end,
          message.user_executable.data_start,
          message.user_executable.table_start);
        loading_clone = false;
        // The shared objects the process had loaded when this task was created (see linux.js), to load here too.
        user_executable_params.dso = message.user_executable.dso;
      }

      let import_object = {
        env: {
          ...host_callbacks,
          memory: message.memory,
        },
      };

      // This is a global error handler that is used when calling Wasm code.
      const wasm_error = (error) => {
        log("Wasm crash: " + error.toString());
        console.error(error);

        if (vmlinux_instance) {
          vmlinux_instance.exports.raise_exception();
          throw new Error("raise_exception() returned");
        } else {
          // Only log stack if vmlinux is not up already - it will dump stacks itself.
          log(error.stack);
          throw error;
        }
      };

      const vmlinux_setup = () => {
        // Instantiate a vmlinux Wasm Module. This will implicitly run __wasm_init_memory, which will effectively:
        // * Copy all passive data segments into their (static) position.
        // * Clear BSS (in its static position).
        // * Drop all passive data segments.
        // An in-memory atomic flag ensures this only happens the first time vmlinux is instantiated on the main memory.
        return WebAssembly.instantiate(message.vmlinux, import_object).then((instance) => {
          vmlinux_instance = instance;
        });
      };

      const vmlinux_run = () => {
        if (message.runner_type == "primary_cpu") {
          // Notify the main thread about init task so that it knows where it resides in memory.
          port.postMessage({
            method: "start_primary",
            init_task: vmlinux_instance.exports.init_task.value,
          });

          // Setup the boot command line. We have the luxury to be able to write to it directly. The maximum length is
          // not set here but is set by COMMAND_LINE_SIZE (defaults to 512 bytes).
          const cmdline = message.boot_cmdline + "\0";
          const cmdline_buffer = Number(vmlinux_instance.exports.boot_command_line.value);
          new Uint8Array(memory.buffer).set(text_encoder.encode(cmdline), cmdline_buffer);

          // Grow the memory to fit initrd and copy it.
          //
          // All typed arrays and views on memory.buffer become invalid by growing and need to be re-created. grow()
          // will return the old size, which becomes our base address for initrd.
          if (arch_bits == 64) {
            const initrd_start = memory.grow(BigInt(((message.initrd.byteLength + 0xFFFF) / 0x10000) | 0)) * 0x10000n;
            const initrd_end = initrd_start + BigInt(message.initrd.byteLength);
            new Uint8Array(memory.buffer).set(new Uint8Array(message.initrd), Number(initrd_start));
            new DataView(memory.buffer).setBigUint64(Number(vmlinux_instance.exports.initrd_start.value), initrd_start, true);
            new DataView(memory.buffer).setBigUint64(Number(vmlinux_instance.exports.initrd_end.value), initrd_end, true);
          } else {
            const initrd_start = memory.grow(((message.initrd.byteLength + 0xFFFF) / 0x10000) | 0) * 0x10000;
            const initrd_end = initrd_start + message.initrd.byteLength;
            new Uint8Array(memory.buffer).set(new Uint8Array(message.initrd), initrd_start);
            new DataView(memory.buffer).setUint32(vmlinux_instance.exports.initrd_start.value, initrd_start, true);
            new DataView(memory.buffer).setUint32(vmlinux_instance.exports.initrd_end.value, initrd_end, true);
          }

          // This will boot the maching on the primary CPU. Later on, it will boot secondaries...
          //
          // _start sets up the Wasm global __stack_pointer to init_stack and calls start_kernel(). Note that this will
          // grow the memory and thus all views on memory.buffer become invalid.
          vmlinux_instance.exports._start();

          // _start() will never return, unless it fails to allocate all memoy it wants to.
          throw new Error("_start did not even succeed in allocating 16 pages of RAM, aborting...");
        } else if (message.runner_type == "secondary_cpu") {
          // start_secondary() will never return. It can be killed by terminate() on this Worker.
          vmlinux_instance.exports._start_secondary(Ulong(message.idle_task));

          throw new Error("start_secondary returned");
        } else if (message.runner_type == "task") {
          // A fresh task, possibly serialized on CPU 0 before secondaries are brought up.
          should_call_clone_callback = vmlinux_instance.exports.ret_from_fork(Ulong(message.prev_task), Ulong(message.new_task));

          // Two cases exist when we reach here:
          // 1. The kthread that spawned init retuned.
          // The code will already have been loaded, just execute it.
          //
          // 2. Someone called clone.
          // We should call the clone callback on the user executable, which has already been loaded.
          //
          // Notably, we don't end up here after exec() syscalls. Instead, the user instance is reloaded directly.
          return;
        } else {
          throw new Error("Unknown runner_type: " + message.runner_type);
        }
      };

      /// This process's dynamic linker. Each shared object it links is reported to the main thread, which hands
      /// the list to the Workers of later clone() children.
      const user_dl = () => {
        if (!user_dylink) {
          const key = Number(user_executable_params.data_start);
          user_dylink = winixDylink.create({
            memory: memory,
            table: user_executable_imports.env.__indirect_function_table,
            main: user_executable_instance,
            mainBase: key,
            env: user_executable_imports.env,
            bits: arch_bits,
            onop: (op) => port.postMessage({ method: "dso_op", key: key, op: op }),
          });
        }
        return user_dylink;
      };

      /// Writes text as a C string of at most capacity bytes; returns its length.
      const put_cstring = (text, buffer, capacity) => {
        if (capacity <= 0) return 0;
        const encoded = text_encoder.encode(text).subarray(0, capacity - 1);
        const memory_u8 = new Uint8Array(memory.buffer);
        memory_u8.set(encoded, buffer);
        memory_u8[buffer + encoded.length] = 0;
        return encoded.length;
      };

      const user_executable_setup = () => {
        const stack_pointer = vmlinux_instance.exports.get_user_stack_pointer();
        const tls_base = vmlinux_instance.exports.get_user_tls_base();

        user_executable_imports = {
          env: {
            memory: memory,
            __memory_base: new WebAssembly.Global({ value: 'i' + arch_bits, mutable: false }, Ulong(user_executable_params.data_start)),
            __stack_pointer: new WebAssembly.Global({ value: 'i' + arch_bits, mutable: true }, stack_pointer),
            __indirect_function_table: new WebAssembly.Table({ initial: 16384, element: "anyfunc" }), // TODO: fix this! Sized for CPython (dylink table 5456); a table this size costs 64 KiB.
            __table_base: new WebAssembly.Global({ value: 'i' + arch_bits, mutable: false }, Ulong(user_executable_params.table_start)),
            __table_base32: new WebAssembly.Global({ value: 'i32', mutable: false }, Number(user_executable_params.table_start)),

            // Exception tag for programs built with wasm setjmp/longjmp support (thrown and caught within the program).
            __c_longjmp: new WebAssembly.Tag({ parameters: ['i' + arch_bits] }),

            // JIT support (blink's wasm backend). winix_jit_compile: the program hands over a small wasm module
            // (exporting one or more functions, importing env.memory and env.table); it is compiled synchronously,
            // instantiated against this program's memory and function table, and its exports are appended to the
            // table in order. Returns the first one's table index, i.e. a C function pointer, or -1.
            // winix_jit_fntype: the wasm signature of one of the program's functions, by function pointer (see
            // parse_user_signatures), or -1.
            winix_jit_compile: (bytes, length) => {
              try {
                const table = user_executable_imports.env.__indirect_function_table;
                const module = new WebAssembly.Module(new Uint8Array(memory.buffer).slice(bytes, bytes + length));
                const instance = new WebAssembly.Instance(module, {
                  env: { memory: memory, table: table, sp: user_executable_imports.env.__stack_pointer },
                });
                const names = WebAssembly.Module.exports(module).map((e) => e.name);
                const index = table.grow(names.length);
                names.forEach((name, k) => table.set(index + k, instance.exports[name]));
                return index;
              } catch (error) {
                log("winix_jit_compile: " + error);
                return -1;
              }
            },
            winix_jit_fntype: (fn) => {
              const sig = user_signatures().signatures.get(fn >>> 0);
              return sig === undefined ? -1n : sig;
            },
            // For inlining: copies the wasm body (locals + code) of the function at fn into out; returns its
            // length, or -1 if it is unknown or does not fit.
            winix_jit_fnbody: (fn, out, cap) => {
              const range = user_signatures().body_ranges.get(fn >>> 0);
              if (!range || range[1] - range[0] > cap) return -1;
              new Uint8Array(memory.buffer).set(user_executable_bytes.subarray(range[0], range[1]), out);
              return range[1] - range[0];
            },
            // memory base, table base, and the global indices of __stack_pointer, __memory_base, __table_base
            winix_jit_bases: (out) => {
              const g = user_signatures().globals;
              new Uint32Array(memory.buffer, out, 5).set([
                Number(user_executable_params.data_start), Number(user_executable_params.table_start),
                g.__stack_pointer ?? -1, g.__memory_base ?? -1, g.__table_base ?? -1,
              ]);
            },

            // Dynamic loading, for guest/dl.c (what the linker does is described in src/dylink.js). The guest reads
            // a shared object's file into memory and asks what it needs: __winix_dl_info stores its memory size,
            // memory alignment, table size and number of needed libraries at out, and __winix_dl_needed gives the
            // name of one of those. It then allocates zeroed memory at base and calls __winix_dl_open, which links
            // the object there, runs its relocations and constructors, and returns a handle (> 0). deps are the
            // handles of its needed libraries. __winix_dl_sym stores the address of a symbol (a function pointer,
            // for a function) at out; handle 0 searches the program and the objects opened with global set.
            // Each returns -1 on failure, and __winix_dl_error then gives the reason.
            __winix_dl_info: (bytes, length, out) => {
              try {
                const info = winixDylink.parse(new Uint8Array(memory.buffer, Number(bytes), Number(length)));
                new Uint32Array(memory.buffer, Number(out), 4).set(
                  [info.memorySize, info.memoryAlign, info.tableSize, info.needed.length]);
                return 0;
              } catch (error) {
                dl_error = String(error.message || error);
                return -1;
              }
            },
            __winix_dl_needed: (bytes, length, index, buffer, capacity) => {
              try {
                const info = winixDylink.parse(new Uint8Array(memory.buffer, Number(bytes), Number(length)));
                if (!(index >= 0 && index < info.needed.length)) throw new Error("no such needed library");
                return put_cstring(info.needed[index], Number(buffer), Number(capacity));
              } catch (error) {
                dl_error = String(error.message || error);
                return -1;
              }
            },
            __winix_dl_open: (bytes, length, base, global, deps, deps_count) => {
              let handle;
              try {
                bytes = Number(bytes);
                handle = user_dl().open(
                  new Uint8Array(memory.buffer).slice(bytes, bytes + Number(length)), Number(base), !!global,
                  Array.from(new Int32Array(memory.buffer, Number(deps), deps_count)));
              } catch (error) {
                dl_error = String(error.message || error);
                return -1;
              }
              // From here on guest code runs (relocations, constructors). Its traps, and the exceptions the host
              // unwinds the program with (exec, signal return), must pass through.
              ++user_nesting;
              user_dylink.init(handle);
              --user_nesting;
              return handle;
            },
            __winix_dl_sym: (handle, name, out) => {
              let address;
              try {
                address = user_dl().sym(handle, get_cstring(memory, Number(name)));
              } catch (error) {
                dl_error = String(error.message || error);
                return -1;
              }
              if (address === undefined) {
                dl_error = "symbol not found";
                return -1;
              }
              if (arch_bits == 32) {
                new DataView(memory.buffer).setUint32(Number(out), address, true);
              } else {
                new DataView(memory.buffer).setBigUint64(Number(out), BigInt(address), true);
              }
              return 0;
            },
            __winix_dl_error: (buffer, capacity) => put_cstring(dl_error, Number(buffer), Number(capacity)),

            // fork(), see FORK_MARKER. buffer is an Asyncify buffer: the addresses of its first free byte and of its
            // end, followed by the space. Returns twice, or an error (negative).
            __winix_fork: (buffer) => {
              const exports = user_executable_instance.exports;
              if (!exports.asyncify_start_unwind || !exports.__set_tls_base) return -ENOSYS;
              if (exports.asyncify_get_state() === 2) {
                exports.asyncify_stop_rewind();
                fork_buffer = 0;
                return fork_result;
              }
              if (user_nesting > 0) return -EAGAIN;
              fork_buffer = Number(buffer);
              exports.asyncify_start_unwind(buffer);
              return 0;  // (Not seen by the program.)
            },

            // To be correct, we should save AND restore these globals between the user instance and vmlinux instance:
            // __stack_pointer <-> __user_stack_pointer
            // __tls_base <-> __user_tls_base
            // The kernel interacts with them in the following ways:
            // * Diagnostics (reading them and displaying them in informational messages).
            // * ret_from_fork: writes stack and tls. We have to deal with it, but not here, as this is not a syscall!
            // * syscall exec: tls should be kept even if the process image is replaced (probably has no real use case).
            // * syscall clone: stack and tls should be transfered to the new instance, unless overridden.
            // * signal handlers: also not a syscall - vmlinux calls the host, perhaps during syscall return!
            // The kernel never modifies neither of them for the task that makes a syscall.
            //
            // To make syscalls faster (allowing them to not go through a slow JavaScript wrapper), we skip transferring
            // them back to the user instance. They always have to be transferred to vmlinux at syscall sites, as a
            // signal being handled in its return path would need to save (and restore) them on its signal stack.
            __wasm_syscall_0: vmlinux_instance.exports.wasm_syscall_0,
            __wasm_syscall_1: vmlinux_instance.exports.wasm_syscall_1,
            __wasm_syscall_2: vmlinux_instance.exports.wasm_syscall_2,
            __wasm_syscall_3: vmlinux_instance.exports.wasm_syscall_3,
            __wasm_syscall_4: vmlinux_instance.exports.wasm_syscall_4,
            __wasm_syscall_5: vmlinux_instance.exports.wasm_syscall_5,
            __wasm_syscall_6: vmlinux_instance.exports.wasm_syscall_6,

            __wasm_abort: () => {
              debugger
              throw WebAssembly.RuntimeError('abort');
            },
          },
        };

        // Instantiate a user Wasm Module. This will implicitly run __wasm_init_memory, which will effectively:
        // * Initialize the TLS pointer (to a data_start-relocated static area, for the first thread).
        // * Copy all passive data segments into their (data_start-relocated) position.
        // * Clear BSS (data_start-relocated).
        // * Drop all passive data segments (except the TLS region, which is saved, but unused in the musl case).
        // An atomic flag ensures this only happens for the first thread to be started (using instantiate).
        //
        // The TLS pointer will be initialized in the following way ways:
        // * kthread-returns-to-init: __user_tls_base would be 0 as it's zero-initialized on the kthreads switch_stack.
        //   (We are ignoring it.) __wasm_init_memory() would initialize it to the static area as described above.
        //
        // * exec: __user_tls_base should have been the value of the process calling exec (during the syscall). However,
        //   we would want to restore it as part of initializing the runtime, which is exactly what __wasm_init_memory()
        //   does. This also means that whatever value the task calling exec() supplied for tls is ignored.
        //
        // * clone: clone explicitly passes its tls pointer to the kernel as part of the syscall. Unless the tls pointer
        //   has been overridden with CLONE_SETTLS, it will be copied from the old task to the new one. This is mostly
        //   useful when CLONE_VFORK is used, in which case the new task can borrow the TLS until it calls exec or exit.
        let woken = user_executable.then((user_module) => WebAssembly.instantiate(user_module, user_executable_imports));

        woken = woken.then((instance) => {
          // Data relocations patch absolute addresses into the process's (shared) data once per program image. A
          // clone() (a vfork child or a new thread) shares the memory the parent already relocated and has since
          // changed: applying them again would reset its relocated pointers (CPython's dtoa pool cursor, among
          // others) behind its back.
          if (!should_call_clone_callback) {
            instance.exports.__wasm_apply_data_relocs();
          }
          if (should_call_clone_callback) {
            // Note: __wasm_init_tls cannot be used as it would also re-initilize the _Thread_local variables' data. But
            // on a clone(), it is none of our business to do that. It's up to the libc to do that as part of pthreads.
            // Indeed, for example on a clone with CLONE_VFORK, the right thing to do may be to borrow the parent's TLS.
            // Unfortunately, LLVM does not export __tls_base directly on dynamic libraries, so we go through a wrapper.
            instance.exports.__set_tls_base(tls_base);
          }
          user_executable_instance = instance;
          if (should_call_clone_callback && user_executable_params.dso) {
            // The parent's function pointers into its shared objects are table indices: give this task's new table
            // the same objects at the same indices. Their data is the parent's, already relocated and initialised.
            user_dl().replay(user_executable_params.dso);
          }
          return instance;
        });

        return woken;
      };

      /// Where the marker for a fork()ed child goes: below the stack pointer, which is the same in parent and child.
      const fork_marker = () => {
        const stack_pointer = Number(user_executable_imports.env.__stack_pointer.value);
        return new Uint32Array(memory.buffer, (stack_pointer & ~15) - 16, 2);
      };

      /// Calls the function that runs the program, which does not return, except to fork().
      const run_user_entry = (instance, entry) => {
        const exports = instance.exports;
        user_nesting = 0;
        for (;;) {
          entry();
          if (!fork_buffer || exports.asyncify_get_state() !== 1) {
            return;
          }
          exports.asyncify_stop_unwind();

          const marker = fork_marker();
          marker[0] = FORK_MARKER;
          marker[1] = fork_buffer;
          // clone(SIGCHLD), with the stack and thread pointers the program has. (The libc has blocked all signals.)
          fork_result = Number(vmlinux_instance.exports.wasm_syscall_5(
            user_executable_imports.env.__stack_pointer.value, exports.__get_tls_base(),
            Ulong(SYS_CLONE), Ulong(SIGCHLD), Ulong(0), Ulong(0), Ulong(0), Ulong(0)));
          fork_marker()[0] = 0;  // (The memory may have grown.)
          exports.asyncify_start_rewind(Ulong(fork_buffer));
        }
      };

      const user_executable_run = (instance) => {
        const marker = should_call_clone_callback && instance.exports.asyncify_start_rewind ? fork_marker() : [0];
        if (marker[0] === FORK_MARKER) {
          // A fork()ed child. Its parent was running _start(), as only a process with a single task can fork.
          should_call_clone_callback = false;
          marker[0] = 0;
          fork_buffer = marker[1];
          fork_result = 0;
          instance.exports.asyncify_start_rewind(Ulong(fork_buffer));
          run_user_entry(instance, instance.exports._start);
          throw new Error("Wasm function _start() returned (it should never return)!");
        } else if (should_call_clone_callback) {
          // We have to reset this state, because if the clone callback calls exec, we have to run _start() instead!
          should_call_clone_callback = false;

          if (instance.exports.__libc_clone_callback) {
            run_user_entry(instance, instance.exports.__libc_clone_callback);
            throw new Error("Wasm function __libc_clone_callback() returned (it should never return)!");
          } else {
            throw new Error("Wasm function __libc_clone_callback() not defined!");
          }
        } else {
          if (instance.exports._start) {
            // Ideally libc would do this instead of the usual __init_array stuff (e.g. override __libc_start_init in
            // musl). However, a reference to __wasm_call_ctors becomes a GOT import in -fPIC code, perhaps rightfully
            // so with the current implementation and use case on LLVM. Anyway, we do it here, slightly early on...
            if (instance.exports.__wasm_call_ctors) {
              instance.exports.__wasm_call_ctors();
            }

            // TLS: somewhat incorrectly contains 0 instead of the TP before exec(). Since we will anyway not care about
            // its value (__wasm_apply_data_relocs() called would have overwritten it in this case) it does not matter.
            run_user_entry(instance, instance.exports._start);
            throw new Error("Wasm function _start() returned (it should never return)!");
          } else {
            throw new Error("Wasm function _start() not defined!");
          }
        }
      };

      const user_executable_error = (error) => {
        if (error instanceof Trap) {
          if (error.kind == "reload_program") {
            // Someone called exec and the currently executing code should stop. We should run the new user code already
            // loaded by wasm_load_executable().
            return user_executable_chain();
          } else if (error.kind == "panic") {
            // This has already been handled - just swallow it. This Worker will be done - but kept for later debugging.
          } else {
            throw new Error("Unexpected Wasm host Trap " + error.kind);
          }
        } else {
          wasm_error(error);
        }
      };

      const user_executable_chain = () => {
        // user_executable_error() may deal with an exec() trap and recursively call run_chain() again.
        return user_executable_setup().then(user_executable_run).catch(user_executable_error);
      };

      // All tasks start in the kernel, some return to userland, where they should never return. If they return, we
      // handle this as an error and wait. Our life ends when the kernel kills us by terminating the whole Worker. Oh,
      // and exex() can trap us, in which case we have to circle back to loading new user code and executing it agian.
      vmlinux_setup().then(vmlinux_run).catch(wasm_error).then(user_executable_chain);
    },
  };

  self.onmessage = (message_event) => {
    const data = message_event.data;
    message_callbacks[data.method](data);
  };

  self.onmessageerror = (error) => {
    throw error;
  };
})(console);
