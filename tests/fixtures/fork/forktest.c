/* fork() in the guest: every property a program may rely on. Prints one line per check; exits 0 if all pass. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <semaphore.h>
#include <setjmp.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static int failures;
#define CHECK(name, ok) do { int ok_ = !!(ok); if (!ok_) failures++; \
	printf("%s %s\n", ok_ ? "ok  " : "FAIL", name); fflush(stdout); } while (0)

static int global = 1;
static _Thread_local int tls = 5;

static int status_of(pid_t pid)
{
	int st;
	if (waitpid(pid, &st, 0) != pid) return -1;
	return WIFEXITED(st) ? WEXITSTATUS(st) : 256 + WTERMSIG(st);
}

/* fork() with a call stack, locals of every type, and stack arrays above it. */
static __attribute__((noinline)) int deep(int n, double d, int64_t l, int *top)
{
	int here = n * 3;
	if (n == 0) {
		pid_t pid = fork();
		if (pid < 0) return -1000;
		*top = pid;
		return pid ? 1 : 2;
	}
	int r = deep(n - 1, d + 0.5, l * 3, top);
	return r + (here == n * 3) + (d > 0) + (l != 0);
}

static void basic(void)
{
	int local = 10, *heap = malloc(sizeof *heap), p[2];
	*heap = 100;
	pipe(p);
	pid_t parent = getpid(), pid = fork();
	if (pid < 0) { printf("FAIL fork: %s\n", strerror(errno)); exit(1); }
	if (!pid) {
		int ok = local == 10 && *heap == 100 && global == 1 && tls == 5 && getppid() == parent && getpid() != parent;
		local = 11; *heap = 101; global = 2; tls = 6;
		write(p[1], "x", 1);
		usleep(20000); /* the parent runs, with its own values */
		ok = ok && local == 11 && *heap == 101 && global == 2 && tls == 6;
		_exit(ok ? 42 : 1);
	}
	char c = 0;
	read(p[0], &c, 1);
	CHECK("child wrote to a pipe", c == 'x');
	CHECK("child's writes are not seen by the parent", local == 10 && *heap == 100 && global == 1 && tls == 5);
	local = 12; *heap = 102; global = 3; tls = 7;
	CHECK("child saw its own memory, and exited 42", status_of(pid) == 42);
	CHECK("parent kept its memory", local == 12 && *heap == 102 && global == 3 && tls == 7);
	global = 1; tls = 5;
	free(heap);
	close(p[0]); close(p[1]);
}

static void stacks(void)
{
	int pid = -1, r = deep(200, 1.0, 1, &pid);
	if (!pid) _exit(r == 2 + 600 ? 7 : 1);
	CHECK("fork below 200 frames", r == 1 + 600 && status_of(pid) == 7);
}

static void ping_pong(void)
{
	int a[2], b[2], n = 0;
	pipe(a); pipe(b);
	pid_t pid = fork();
	if (!pid) {
		int own = 0;
		while (read(a[0], &n, sizeof n) == sizeof n && n >= 0) { own += n; n++; write(b[1], &n, sizeof n); }
		_exit(own == 199 * 200 / 2 ? 0 : 1);
	}
	int ok = 1;
	for (int i = 0; i < 200; i++) {
		n = i;
		write(a[1], &n, sizeof n);
		read(b[0], &n, sizeof n);
		ok = ok && n == i + 1;
	}
	n = -1;
	write(a[1], &n, sizeof n);
	CHECK("200 round trips between parent and child", ok && status_of(pid) == 0);
	close(a[0]); close(a[1]); close(b[0]); close(b[1]);
}

static void tree(void)
{
	/* 3 levels, 2 children each: every process checks its own path through the tree. */
	int path = 1, depth = 0, kids = 0;
	pid_t top = getpid(), pids[2];
again:
	for (kids = 0; kids < 2; kids++) {
		pids[kids] = fork();
		if (!pids[kids]) {
			path = path * 2 + kids;
			if (++depth < 3) goto again;
			_exit(path >= 8 && path < 16 ? 1 : 100);
		}
	}
	int sum = status_of(pids[0]) + status_of(pids[1]);
	if (getpid() != top) _exit(sum);
	CHECK("a tree of 14 processes", sum == 8);
}

static void shared(void)
{
	int *m = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
	if (m == MAP_FAILED) { CHECK("MAP_SHARED", 0); return; }
	m[0] = 1;
	pid_t pid = fork();
	if (!pid) { m[1] = m[0] + 1; _exit(0); }
	int st = status_of(pid);
	CHECK("MAP_SHARED memory is shared", st == 0 && m[1] == 2);
	munmap(m, 4096);
}

static void semaphore(void)
{
	sem_t *s = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
	sem_init(s, 1, 0);
	pid_t pid = fork();
	if (!pid) { usleep(20000); sem_post(s); _exit(0); }
	struct timespec t;
	clock_gettime(CLOCK_REALTIME, &t);
	t.tv_sec += 5;
	int r = sem_timedwait(s, &t);
	CHECK("process-shared semaphore", r == 0 && status_of(pid) == 0);
	munmap(s, 4096);
}

static void run_exec(void)
{
	pid_t pid = fork();
	if (!pid) { execl("/bin/sh", "sh", "-c", "exit 9", (char *)0); _exit(1); }
	CHECK("fork + exec", status_of(pid) == 9);
	pid = fork();
	if (!pid) { sleep(20); _exit(0); }
	kill(pid, SIGKILL);
	CHECK("kill a child", status_of(pid) == 256 + SIGKILL);
}

static volatile sig_atomic_t got;
static int fork_errno;
static void on_signal(int sig) { got = sig; }
static void forks_in_handler(int sig) { got = sig; if (fork() < 0) fork_errno = errno; }

static void signals(void)
{
	signal(SIGUSR1, on_signal);
	pid_t parent = getpid(), pid = fork();
	if (!pid) { kill(parent, SIGUSR1); _exit(got ? 1 : 0); }
	int st = status_of(pid);
	CHECK("a signal from the child, handled by the parent only", st == 0 && got == SIGUSR1);
	got = 0;
	pid = fork();
	if (!pid) { while (!got) usleep(1000); _exit(got == SIGUSR1 ? 3 : 1); }
	usleep(5000);
	kill(pid, SIGUSR1);
	CHECK("a signal to the child, by an inherited handler", status_of(pid) == 3 && got == 0);
	signal(SIGUSR2, forks_in_handler);
	raise(SIGUSR2);
	CHECK("fork in a signal handler fails cleanly (EAGAIN)", got == SIGUSR2 && fork_errno == EAGAIN);
}

static jmp_buf env;
static __attribute__((noinline)) void jumps(int v) { longjmp(env, v); }

static void jump(void)
{
	volatile int where = 0;
	int v = setjmp(env);
	if (v == 0) {
		pid_t pid = fork();
		if (!pid) { where = 1; jumps(5); }
		where = 2;
		CHECK("longjmp in the child, to before the fork", status_of(pid) == 5);
		jumps(6);
	}
	if (where == 1) _exit(v);
	CHECK("longjmp in the parent", v == 6 && where == 2);
}

static void *thread_main(void *arg) { usleep(1000); return (char *)arg + 1; }
static void *thread_forks(void *arg) { pid_t p = fork(); if (!p) _exit(0); *(int *)arg = p < 0 ? errno : 0; return 0; }

static void threads(void)
{
	pthread_t t;
	void *r = 0;
	pid_t pid = fork();
	if (!pid) {
		int bad = 0;
		for (int i = 0; i < 5; i++)
			if (pthread_create(&t, 0, thread_main, (void *)1) || pthread_join(t, &r) || r != (void *)2) bad = 1;
		_exit(bad);
	}
	int bad = pthread_create(&t, 0, thread_main, (void *)7) || pthread_join(t, &r) || r != (void *)8;
	CHECK("threads in parent and child", status_of(pid) == 0 && !bad);
	int err = 0;
	pthread_create(&t, 0, thread_forks, &err);
	pthread_join(t, 0);
	CHECK("fork with several threads fails cleanly (EAGAIN)", err == EAGAIN);
}

static void busy(void)
{
	/* A child that never blocks must not keep its parent from running. */
	pid_t pid = fork();
	if (!pid) for (;;) getppid();
	usleep(50000);
	kill(pid, SIGKILL);
	CHECK("a busy child does not starve its parent", status_of(pid) == 256 + SIGKILL);
}

static void memory(void)
{
	size_t n = 32 << 20;
	unsigned *m = mmap(0, n, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	for (size_t i = 0; i < n / 4; i += 1024) m[i] = i;
	pid_t pid = fork();
	if (!pid) {
		int ok = 1;
		for (size_t i = 0; i < n / 4; i += 1024) { ok = ok && m[i] == i; m[i] = ~i; }
		usleep(1000);
		for (size_t i = 0; i < n / 4; i += 1024) ok = ok && m[i] == (unsigned)~i;
		munmap((char *)m + n / 2, n / 2); /* part of a region both have */
		_exit(!ok);
	}
	int st = status_of(pid), ok = 1;
	for (size_t i = 0; i < n / 4; i += 1024) ok = ok && m[i] == i;
	CHECK("32 MiB of private memory", st == 0 && ok);
	CHECK("unmap it in parts", !munmap(m, n / 4) && !munmap((char *)m + n / 4, n - n / 4));
}

static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1e3 + t.tv_nsec / 1e6; }

static void many(void)
{
	int ok = 1;
	double t = now();
	for (int i = 0; i < 100; i++) {
		pid_t pid = fork();
		if (!pid) _exit(i & 127);
		ok = ok && status_of(pid) == (i & 127);
	}
	t = now() - t;
	CHECK("100 forks in a row", ok);
	printf("     (%.2f ms each)\n", t / 100);
}

int main(int argc, char **argv)
{
	setvbuf(stdout, 0, _IOLBF, 0);
	basic(); stacks(); ping_pong(); tree(); shared(); semaphore(); run_exec(); signals(); jump(); threads(); busy(); memory(); many();
	printf(failures ? "%d FAILED\n" : "all passed\n", failures);
	return failures != 0;
}
