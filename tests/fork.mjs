// fork() in the guest (patches/kernel/0010, patches/runtime/0009): a C program that checks what fork() promises, then
// GNU bash, which needs it for subshells, pipelines and job control. Build first:
// scripts/build.sh packages forktest bash. Serve dist/ with `node scripts/serve.mjs dist 8000`, then:
// node tests/fork.mjs [origin]. Writes build/fork-results.json. Env: PW_CHANNEL (e.g. msedge), PLAYWRIGHT_CORE (path
// to playwright-core). FORK_ROUNDS (default 5) sets how often the C program runs.
import { createRequire } from "node:module";
import fs from "node:fs";
fs.mkdirSync("build", { recursive: true });

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? "playwright-core");
const origin = process.argv[2] ?? "http://127.0.0.1:8000";
const rounds = Number(process.env.FORK_ROUNDS ?? 5);

// [name, script, expected stdout]
const BASH = [
  ["version", 'echo "${BASH_VERSINFO[0]}"', "5\n"],
  ["a subshell keeps its variables to itself", "x=1; (x=2; echo $x); echo $x", "2\n1\n"],
  ["subshells in subshells", "x=a; ( x=${x}b; ( x=${x}c; echo $x ); echo $x ); echo $x", "abc\nab\na\n"],
  ["command substitution runs functions", "f() { v=in; echo \"got $1\"; }; v=out; r=$(f 7); echo \"$r $v\"", "got 7 out\n"],
  ["a pipeline of shell code", "for i in 3 1 2; do echo $i; done | sort | while read -r n; do echo \"<$n>\"; done", "<1>\n<2>\n<3>\n"],
  ["PIPESTATUS", "(exit 3) | (exit 4) | true; echo \"${PIPESTATUS[*]}\"", "3 4 0\n"],
  ["arrays", "a=(x 'y z' w); a+=(v); echo ${#a[@]} \"${a[1]}\"; declare -A m=([k]=1 [j]=2); echo $((m[k] + m[j]))", "4 y z\n3\n"],
  ["process substitution", "diff <(printf 'a\\nb\\n') <(printf 'a\\nc\\n') | grep -c '^[-+][bc]'", "2\n"],
  ["here documents and strings", "tr a-z A-Z <<< hello; cat <<E\n$((6 * 7))\nE", "HELLO\n42\n"],
  ["background jobs and wait", "(sleep 0.1; exit 5) & p=$!; (exit 6) & q=$!; wait $p; a=$?; wait $q; echo $a $?", "5 6\n"],
  ["traps", "trap 'echo bye' EXIT; (trap 'echo sub' EXIT); trap 'echo usr1' USR1; kill -USR1 $$; echo end", "sub\nusr1\nend\nbye\n"],
  ["coproc", "coproc { read -r l; echo \"re: $l\"; }; echo hi >&${COPROC[1]}; read -r r <&${COPROC[0]}; echo $r", "re: hi\n"],
  ["set -e in a subshell", "( set -e; false; echo no ); echo $?", "1\n"],
  ["recursion through command substitution", "f() { (( $1 )) && echo $(( $1 + $(f $(( $1 - 1 ))) )) || echo 0; }; f 8", "36\n"],
  ["100 subshells", "n=0; for i in {1..100}; do n=$(( n + $(echo $i) )); done; echo $n", "5050\n"],
];

const browser = await chromium.launch({ channel: process.env.PW_CHANNEL });
let results = [], pageError = null;
try {
  const page = await browser.newPage();
  page.on("pageerror", (e) => { pageError = String(e); });
  await page.goto(`${origin}/api.html`); // a page that boots nothing by itself
  results = await page.evaluate(async ({ BASH, rounds }) => {
    const { Winix } = await import("/winix.js");
    const out = [];
    const check = async (name, w, cmd, test) => {
      const t0 = performance.now();
      const r = await w.exec(cmd, { timeoutMs: 30000 }).catch((e) => ({ error: String(e.message || e) }));
      const ok = !r.error && test(r);
      out.push({ name, ok, ms: performance.now() - t0, detail: ok ? "" : JSON.stringify(r).slice(0, 2000) });
      return r;
    };
    // Two machines at once.
    const program = async () => {
      const w = await Winix.boot();
      await check("apt-get install forktest", w, "apt-get install -y forktest 2>&1", (r) => r.exitCode === 0);
      for (let i = 1; i <= rounds; i++) {
        await check(`forktest, round ${i}`, w, "forktest", (r) => r.exitCode === 0 && r.stdout.endsWith("all passed\n") && !r.stdout.includes("FAIL"));
      }
      await finish(w, "[f]orktest");
    };
    const bash = async () => {
      const w = await Winix.boot();
      await check("apt-get install bash", w, "apt-get install -y bash 2>&1", (r) => r.exitCode === 0);
      for (const [name, script, expected] of BASH) {
        await w.writeFile("/work/t.sh", script + "\n");
        await check(`bash: ${name}`, w, "/bin/bash /work/t.sh", (r) => r.stdout === expected && r.stderr === "");
      }
      await check("apt-get remove brings back BusyBox's /bin/bash", w, "apt-get remove bash >/dev/null; /bin/bash -c 'echo ok'; readlink /bin/bash",
        (r) => r.stdout === "ok\nbusybox\n");
      await finish(w, "bin/[b]ash /work");
    };
    const finish = async (w, processes) => {
      await check("nothing is left running", w, `ps | grep -c '${processes}'`, (r) => r.stdout === "0\n");
      await check("the kernel saw no errors", w, "dmesg | grep -ciE 'bug|warn|oops|panic'", (r) => r.stdout === "0\n");
      w.dispose();
    };
    await Promise.all([program(), bash()]);
    return out;
  }, { BASH, rounds });
} catch (e) {
  results.push({ name: "page", ok: false, ms: 0, detail: String(e) });
} finally {
  await browser.close();
}
if (pageError) results.push({ name: "no page errors", ok: false, ms: 0, detail: pageError });
fs.writeFileSync("build/fork-results.json", JSON.stringify(results, null, 2));
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}  (${Math.round(r.ms)} ms)${r.ok ? "" : "\n      " + r.detail}`);
const failed = results.filter((r) => !r.ok).length;
console.log(failed ? `${failed} FAILED` : `all ${results.length} passed`);
process.exit(failed ? 1 : 0);
