# GNU bash, with subshells, pipelines, job control and process substitution on a real fork() (make_forkable in
# scripts/build-packages.sh, patches/kernel/0010). Sourced by scripts/build-packages.sh.
NAME=bash
VERSION=5.3
DEPS=-
DESC="GNU bash, the Bourne Again SHell"
URL=https://ftp.gnu.org/gnu/bash/bash-$VERSION.tar.gz
SHA256=0d5cd86965f869a26cf64f4b71be7b96f90a3ba8b3d74e27e8e9d9d5550f31ba

build() {
	fetch "$URL" "$SHA256" src.tar.gz "https://ftpmirror.gnu.org/bash/bash-$VERSION.tar.gz"
	tar xzf src.tar.gz --strip-components=1
	# What configure would find out by running programs. sigsetjmp: LLVM lowers only setjmp and longjmp.
	# clang's wasm32 has no main() with a third argument. bash can do without, but declares env only on some systems.
	sed -i 's/^#if defined (__OPENNT) || defined (__MVS__)/#if defined (NO_MAIN_ENV_ARG)/' shell.c
	export CC="$WASM_CC" CC_FOR_BUILD=/usr/bin/gcc WINIX_STRICT_LINK=1 CPPFLAGS=-DNO_MAIN_ENV_ARG
	export bash_cv_func_sigsetjmp=missing bash_cv_job_control_missing=present bash_cv_sys_named_pipes=present \
		bash_cv_getcwd_malloc=yes bash_cv_printf_a_format=yes bash_cv_wcwidth_broken=no bash_cv_unusable_rtsigs=no \
		bash_cv_func_strcoll_broken=no bash_cv_must_reinstall_sighandlers=no bash_cv_dup2_broken=no \
		bash_cv_pgrp_pipe=no bash_cv_sys_siglist=yes bash_cv_dev_fd=absent bash_cv_dev_stdin=absent \
		bash_cv_wexitstatus_offset=8 bash_cv_func_ctype_nonascii=no bash_cv_getenv_redef=yes
	./configure --host=wasm32-unknown-linux-musl --prefix=/usr --without-bash-malloc --disable-nls \
		ac_cv_func_dlopen=no ac_cv_func_dlsym=no ac_cv_func_dlclose=no ac_cv_lib_dl_dlopen=no || return 1
	make -j"$(nproc)" bash || return 1
	mkdir -p "$DEST/usr/bin" "$DEST/bin"
	cp bash "$DEST/usr/bin/bash" || return 1
	make_forkable "$DEST/usr/bin/bash" || return 1
	python3 "$REPO/scripts/wasm-syms.py" check-program "$DEST/usr/bin/bash" || return 1
	set_stack_size "$DEST/usr/bin/bash" $((1024 * 1024))
	ln -s ../usr/bin/bash "$DEST/bin/bash"
}
