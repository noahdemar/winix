# fork() test: a program (tests/fixtures/fork) run in the guest by tests/fork.mjs. Sourced by scripts/build-packages.sh;
# built only when named (scripts/build.sh packages forktest).
EXPERIMENTAL=1
NAME=forktest
VERSION=1
DEPS=-
DESC="fork() test program (for tests/fork.mjs)"

build() {
	mkdir -p "$DEST/usr/bin"
	cc_compile -c "$REPO/tests/fixtures/fork/forktest.c" -o forktest.o || return 1
	cc_link forktest.o -o "$DEST/usr/bin/forktest" || return 1
	make_forkable "$DEST/usr/bin/forktest" || return 1
	python3 "$REPO/scripts/wasm-syms.py" check-program "$DEST/usr/bin/forktest"
}
