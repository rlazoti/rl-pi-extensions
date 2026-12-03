import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { LOST_TERMINAL_HINT, outcomeOf, RECLAIM_SCRIPT, reclaimTerminal, type SpawnSyncFn } from "./terminal.ts";

test("outcomeOf: every way the perl run can end", () => {
	assert.equal(outcomeOf({ status: 0 }), "owned");
	assert.equal(outcomeOf({ status: 1 }), "reclaimed");
	assert.equal(outcomeOf({ status: 2 }), "failed");
	assert.equal(outcomeOf({ status: 3 }), "failed");
	assert.equal(outcomeOf({ status: 4 }), "not-a-terminal");
	assert.equal(outcomeOf({ status: 255 }), "failed", "a perl that dies (e.g. no POSIX module) is not taken as success");
	assert.equal(outcomeOf({ status: null }), "unavailable", "killed by the timeout");
	assert.equal(outcomeOf({ status: null, error: Object.assign(new Error("spawn perl ENOENT"), { code: "ENOENT" }) }), "unavailable");
});

test("reclaimTerminal: no terminal, no perl run; otherwise perl on the inherited stdin, never detached", () => {
	const calls: Array<{ file: string; args: string[]; options: unknown }> = [];
	const run: SpawnSyncFn = (file, args, options) => {
		calls.push({ file, args, options });
		return { status: 1, error: undefined };
	};
	assert.equal(reclaimTerminal(false, run), "not-a-terminal");
	assert.equal(calls.length, 0);
	assert.equal(reclaimTerminal(true, run), "reclaimed");
	assert.deepEqual(calls, [{ file: "perl", args: ["-e", RECLAIM_SCRIPT], options: { stdio: ["inherit", "ignore", "ignore"], timeout: 5000 } }]);
});

test("LOST_TERMINAL_HINT names the way back", () => {
	assert.match(LOST_TERMINAL_HINT, /`fg`/);
	assert.ok(LOST_TERMINAL_HINT.endsWith("\n"), "the shell's own suspended line starts on a fresh row");
});

const hasPerl = spawnSync("perl", ["-MPOSIX", "-e", "1"], { timeout: 5000 }).status === 0;
const hasPty = spawnSync("python3", ["-c", "import pty"], { timeout: 5000 }).status === 0;
const hasZsh = spawnSync("/bin/zsh", ["-c", "true"], { timeout: 5000 }).status === 0;
const hasBash = spawnSync("/bin/bash", ["-c", "true"], { timeout: 5000 }).status === 0;

test("real perl: the script compiles and reports a non-terminal stdin as such", { skip: !hasPerl && "perl not installed" }, () => {
	const result = spawnSync("perl", ["-e", RECLAIM_SCRIPT], { stdio: ["ignore", "ignore", "pipe"], timeout: 5000 });
	assert.equal(result.stderr.toString(), "");
	assert.equal(outcomeOf(result), "not-a-terminal");
});

/*
 * The bug, in a real terminal: a pseudo-terminal whose foreground process
 * group is a node process standing in for Pi. It runs a command the way
 * takeover does (spawnSync, stdio inherited) and then asks `ps` whether its
 * group still owns the terminal. String assertions on the plan cannot see
 * this; only a terminal can.
 */
const PTY_RUNNER = `
import os, pty, select, sys, time
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
out = b""
deadline = time.time() + 20
while time.time() < deadline:
    ready, _, _ = select.select([fd], [], [], 0.5)
    if ready:
        try:
            data = os.read(fd, 4096)
        except OSError:
            break
        if not data:
            break
        out += data
os.waitpid(pid, 0)
sys.stdout.write(out.decode(errors="replace"))
`;

const PROBE = `
import { execFileSync, spawnSync } from "node:child_process";
const [launchUrl, terminalUrl, scenario, shell] = process.argv.slice(2);
const { planLaunch } = await import(launchUrl);
const { reclaimTerminal } = await import(terminalUrl);
const owns = () => {
	const [pgid, tpgid] = execFileSync("ps", ["-o", "pgid=,tpgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim().split(/\\s+/);
	return pgid === tpgid;
};
const result = { before: owns() };
const config = { command: "sleep 0.2", mode: "takeover", interactive: true, tmux: { split: "right" } };
if (scenario === "plan") {
	const plan = planLaunch(config, { dir: process.cwd() }, { shell });
	spawnSync(plan.file, plan.args, { cwd: plan.cwd, stdio: "inherit" });
	result.after = owns();
} else if (scenario === "unfixed") {
	// The shape that stopped Pi: job control on, one command, so zsh execs it.
	spawnSync(shell, ["-ic", "sleep 0.2"], { stdio: "inherit" });
	result.lost = !owns();
	result.outcome = reclaimTerminal(process.stdin.isTTY === true);
	result.after = owns();
} else {
	result.outcome = reclaimTerminal(process.stdin.isTTY === true);
	result.after = owns();
}
console.log("RESULT " + JSON.stringify(result));
`;

function inPty(t: test.TestContext, scenario: string, shell: string): Record<string, unknown> {
	const dir = mkdtempSync(join(tmpdir(), "pi-open-worktree-pty-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	// No user rc files: an empty ZDOTDIR (with a .zshrc, so zsh never offers
	// its new-user menu) and a HOME with no .bashrc.
	writeFileSync(join(dir, ".zshrc"), "");
	writeFileSync(join(dir, "runner.py"), PTY_RUNNER);
	writeFileSync(join(dir, "probe.mjs"), PROBE);
	const url = (name: string) => pathToFileURL(join(import.meta.dirname, name)).href;
	const result = spawnSync(
		"python3",
		[join(dir, "runner.py"), process.execPath, "--experimental-strip-types", "--no-warnings", join(dir, "probe.mjs"), url("launch.ts"), url("terminal.ts"), scenario, shell],
		{ cwd: dir, encoding: "utf8", timeout: 30_000, env: { PATH: process.env.PATH, HOME: dir, ZDOTDIR: dir, TERM: "dumb" } },
	);
	const line = result.stdout.split(/\r?\n/).find((row) => row.includes("RESULT "));
	assert.ok(line, `probe printed no result:\n${result.stdout}\n${result.stderr}`);
	return JSON.parse(line.slice(line.indexOf("RESULT ") + 7)) as Record<string, unknown>;
}

const ptySkip = !hasPty ? "python3 with pty not available" : !hasPerl ? "perl not installed" : false;

for (const [shell, available] of [["/bin/zsh", hasZsh], ["/bin/bash", hasBash]] as const) {
	test(`real pty: Pi still owns the terminal after a planned takeover through ${shell}`, { skip: ptySkip || (!available && `${shell} not installed`), timeout: 40_000 }, (t) => {
		assert.deepEqual(inPty(t, "plan", shell), { before: true, after: true });
	});
}

test("real pty: the terminal a job-control shell kept is taken back", { skip: ptySkip || (!hasZsh && "/bin/zsh not installed"), timeout: 40_000 }, (t) => {
	assert.deepEqual(inPty(t, "unfixed", "/bin/zsh"), { before: true, lost: true, outcome: "reclaimed", after: true }, "lost: true is the bug reproducing");
});

test("real pty: a terminal Pi already owns is left alone", { skip: ptySkip, timeout: 40_000 }, (t) => {
	assert.deepEqual(inPty(t, "owned", "/bin/sh"), { before: true, outcome: "owned", after: true });
});
