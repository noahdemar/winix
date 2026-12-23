// OCI images in the guest (guest/oci): a small image made here, with two layers and whiteouts, is loaded and run.
// Needs the blink package (scripts/build.sh packages blink). With WINIX_TEST_NET=1, unmodified images from Docker Hub
// are pulled and run too, through the dev server's /__proxy. Serve dist/ with `node scripts/serve.mjs dist 8000`, then:
// node tests/oci.mjs [origin]. Writes build/oci-results.json. Env: PW_CHANNEL (e.g. msedge), PLAYWRIGHT_CORE (path to
// playwright-core).
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import fs from "node:fs";
fs.mkdirSync("build", { recursive: true });

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const origin = process.argv[2] ?? "http://127.0.0.1:8000";

// --- An image ---------------------------------------------------------------------------------------------------
/// A tar archive (ustar) of [path, content or null for a directory, mode].
const tar = (entries) => {
  const blocks = [];
  for (const [path, content, mode = content === null ? 0o755 : 0o644] of entries) {
    const data = Buffer.from(content ?? ""), h = Buffer.alloc(512);
    h.write(path, 0);
    h.write(mode.toString(8).padStart(7, "0"), 100);
    h.write("0000000", 108); h.write("0000000", 116);
    h.write(data.length.toString(8).padStart(11, "0"), 124);
    h.write("00000000000", 136);
    h.write("        ", 148);
    h.write(content === null ? "5" : "0", 156);
    h.write("ustar\0" + "00", 257);
    h.write(h.reduce((a, b) => a + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
};
/// A static x86-64 program: writes its last argument and a newline, and exits with the number of its arguments.
const program = () => {
  const code = Buffer.from([
    0x4c, 0x8b, 0x24, 0x24,                    // mov r12, [rsp]        argc
    0x4a, 0x8b, 0x34, 0xe4,                    // mov rsi, [rsp+r12*8]  argv[argc-1]
    0x31, 0xd2,                                // xor edx, edx
    0x80, 0x3c, 0x16, 0x00, 0x74, 0x05,        // 1: cmp byte [rsi+rdx], 0; je 2f
    0x48, 0xff, 0xc2, 0xeb, 0xf5,              // inc rdx; jmp 1b
    0xc6, 0x04, 0x16, 0x0a, 0x48, 0xff, 0xc2,  // 2: mov byte [rsi+rdx], '\n'; inc rdx
    0xbf, 1, 0, 0, 0, 0xb8, 1, 0, 0, 0, 0x0f, 0x05,        // write(1, rsi, rdx)
    0x44, 0x89, 0xe7, 0xb8, 60, 0, 0, 0, 0x0f, 0x05,       // exit(argc)
  ]);
  const head = Buffer.alloc(120), size = BigInt(120 + code.length), base = 0x400000n;
  head.write("\x7fELF\x02\x01\x01", 0, "latin1");
  head.writeUInt16LE(2, 16); head.writeUInt16LE(62, 18); head.writeUInt32LE(1, 20);
  head.writeBigUInt64LE(base + 120n, 24); head.writeBigUInt64LE(64n, 32);
  head.writeUInt16LE(64, 52); head.writeUInt16LE(56, 54); head.writeUInt16LE(1, 56);
  head.writeUInt32LE(1, 64); head.writeUInt32LE(5, 68);
  head.writeBigUInt64LE(base, 80); head.writeBigUInt64LE(base, 88);
  head.writeBigUInt64LE(size, 96); head.writeBigUInt64LE(size, 104); head.writeBigUInt64LE(0x1000n, 112);
  return Buffer.concat([head, code]);
};
const image = () => {
  const files = [["blobs", null], ["blobs/sha256", null]];
  const blob = (data, mediaType) => {
    const hex = createHash("sha256").update(data).digest("hex");
    files.push([`blobs/sha256/${hex}`, data]);
    return { mediaType, digest: `sha256:${hex}`, size: data.length };
  };
  const json = (value, type) => blob(Buffer.from(JSON.stringify(value)), type);
  const layers = [
    tar([["bin", null], ["bin/show", program(), 0o755], ["etc", null], ["etc/gone", "x"], ["etc/kept", "x"], ["data", null], ["data/old", "x"]]),
    tar([["etc", null], ["etc/.wh.gone", ""], ["data", null], ["data/.wh..wh..opq", ""], ["data/new", "x"]]),
  ].map((t, i) => (i ? blob(t, "application/vnd.oci.image.layer.v1.tar")
    : blob(gzipSync(t), "application/vnd.oci.image.layer.v1.tar+gzip")));
  const config = json({ architecture: "amd64", os: "linux", config: { Entrypoint: ["show"], Cmd: ["from the image"], WorkingDir: "/data" } },
    "application/vnd.oci.image.config.v1+json");
  const manifest = json({ schemaVersion: 2, config, layers }, "application/vnd.oci.image.manifest.v1+json");
  const other = { ...manifest, digest: `sha256:${"0".repeat(64)}`, platform: { os: "linux", architecture: "arm64" } };
  return tar([["oci-layout", '{"imageLayoutVersion":"1.0.0"}'], ...files,
    ["index.json", JSON.stringify({ schemaVersion: 2, manifests: [other, { ...manifest, platform: { os: "linux", architecture: "amd64" } }] })]]);
};

// [name, command, expected stdout (or, after a slash, a pattern for it)]
const NET = [
  ["hello-world", "oci run hello-world", "/Hello from Docker!"],
  ["alpine: a shell script", `oci run -e WHO=winix alpine:3.20 sh -c 'echo "$WHO $(cat /etc/alpine-release | cut -d. -f1,2)"; (x=1; exit 3); echo $?; printf "b\\na\\n" | sort | tr "\\n" " "'`, "winix 3.20\n3\na b "],
  ["busybox: its root is the image's", "oci run -w /tmp busybox:1.36 sh -c 'pwd; ls /bin | grep -c .; test -e /usr/bin/qjs; echo $?'", "/^\\/tmp\\n\\d{3}\\n1\\n$"],
  ["debian (glibc): bash forks", `oci run debian:12-slim bash -c 'a=(1 2 3); echo "$(for i in "\${a[@]}"; do (echo $((i * i))); done | paste -sd+)"; . /etc/os-release; echo $ID'`, "1+4+9\ndebian\n"],
  ["python: fork and subprocess", `oci run python:3.12-alpine python -c 'import os, subprocess as s; os.fork() or os._exit(7); print(os.wait()[1] >> 8, s.check_output(["uname", "-m"]))'`, "7 b'x86_64\\n'\n"],
  // The entrypoint's scripts, a master and a worker process under another user, and a connection to it.
  ["nginx: serves a page", `(oci run nginx:alpine >/tmp/log 2>&1 &); for i in $(seq 40); do sleep 1; wget -T 5 -qO- http://127.0.0.1/ 2>/dev/null | grep '<title>' && break; done; ps | grep -c '^ *[0-9]* 101 '`, "<title>Welcome to nginx!</title>\n1\n"],
];

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL });
let results = [], pageError = null;
try {
  const page = await browser.newPage();
  page.on("pageerror", (e) => { pageError = String(e); });
  await page.goto(`${origin}/api.html`); // a page that boots nothing by itself
  results = await page.evaluate(async ({ archive, NET }) => {
    const { Winix, proxyFetch, wisp } = await import("/winix.js");
    const out = [];
    const check = async (name, w, cmd, test) => {
      const t0 = performance.now();
      const r = await w.exec(cmd, { timeoutMs: 180000 }).catch((e) => ({ error: String(e.message || e) }));
      const ok = !r.error && test(r);
      out.push({ name, ok, ms: performance.now() - t0, detail: ok ? "" : JSON.stringify(r).slice(0, 2000) });
    };
    const start = async () => {
      const w = await Winix.boot({ fetch: proxyFetch(), net: wisp("/__wisp") });
      await check("apt-get install blink", w, "apt-get install -y blink 2>&1", (r) => r.exitCode === 0);
      return w;
    };
    const offline = async () => {
      const w = await start();
      await w.writeFile("/work/image.tar", Uint8Array.from(atob(archive), (c) => c.charCodeAt(0)));
      await check("oci load", w, "oci load /work/image.tar test/show:1", (r) => r.exitCode === 0);
      await check("whiteouts", w, "cd /var/lib/oci/*show*/rootfs && find data etc -type f | sort", (r) => r.stdout === "data/new\netc/kept\n");
      await check("the image's command", w, "oci run test/show:1", (r) => r.stdout === "from the image\n" && r.exitCode === 2);
      await check("our arguments", w, "oci run --rm test/show:1 a 'b c'", (r) => r.stdout === "b c\n" && r.exitCode === 3);
      await check("nothing stays mounted", w, "grep -c /var/lib/oci /proc/mounts", (r) => r.stdout === "0\n");
      await check("oci images", w, "oci images", (r) => /^test\/show:1\t/.test(r.stdout));
      await check("a program that is not there", w, "oci run --entrypoint nope test/show:1", (r) => r.exitCode === 127 && /not found/.test(r.stderr));
      await check("a damaged blob is refused", w,
        "mkdir /tmp/x && tar xf /work/image.tar -C /tmp/x && for f in /tmp/x/blobs/sha256/*; do echo >> $f; done && tar cf /tmp/bad.tar -C /tmp/x . && oci load /tmp/bad.tar bad:1",
        (r) => r.exitCode === 1 && /checksum mismatch/.test(r.stderr));
      await check("oci rmi", w, "oci rmi test/show:1 && oci images", (r) => r.exitCode === 0 && r.stdout === "");
      w.dispose();
    };
    const online = async ([name, cmd, expected]) => {
      const w = await start();
      await check(name, w, cmd, (r) => r.exitCode === 0 && (expected[0] === "/" ? new RegExp(expected.slice(1)).test(r.stdout) : r.stdout === expected));
      w.dispose();
    };
    await Promise.all([offline(), ...NET.map(online)]);
    return out;
  }, { archive: image().toString("base64"), NET: process.env.WINIX_TEST_NET ? NET : [] });
} catch (e) {
  results.push({ name: "page", ok: false, ms: 0, detail: String(e) });
} finally {
  await browser.close();
}
if (pageError) results.push({ name: "no page errors", ok: false, ms: 0, detail: pageError });
fs.writeFileSync("build/oci-results.json", JSON.stringify(results, null, 2));
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${Math.round(r.ms)} ms)${r.ok ? "" : "\n      " + r.detail}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
process.exit(failed ? 1 : 0);
