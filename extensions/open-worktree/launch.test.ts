import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DEFAULT_CONFIG } from "./config.ts";
import { expandCommand, planLaunch, shellQuote, takeoverShellArgs } from "./launch.ts";

test("shellQuote round-trips through a real shell", () => {
	for (const value of ["plain", "with space", "it's", "$HOME `x` \"q\"", "a\nb", ""]) {
		const out = execFileSync("/bin/sh", ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf8" });
		assert.equal(out, value);
	}
});

test("expandCommand: known placeholders quoted, unknown left, missing value empty", () => {
	assert.equal(expandCommand("et .", { dir: "/a" }), "et .");
	assert.equal(expandCommand("open -a Emacs {dir} --branch={branch}", { dir: "/a b", branch: "fix" }), "open -a Emacs '/a b' --branch='fix'");
	assert.equal(expandCommand("x {repo} {other}", { dir: "/a" }), "x '' {other}");
});

test("expandCommand: {worktree} is the worktree's root, {dir} the directory opened in it", () => {
	const target = { dir: "/w/src/areas/banking", worktree: "/w/src" };
	assert.equal(expandCommand("code {worktree} {dir}", target), "code '/w/src' '/w/src/areas/banking'");
	assert.equal(expandCommand("code {worktree}", { dir: "/w/src" }), "code '/w/src'", "no subdirectory: both name the root");
	assert.ok("error" in planLaunch({ ...DEFAULT_CONFIG, command: "{worktree} ." }, target, {}), "same rule as the other placeholders");
});

test("quoted and bare placeholders both deliver exactly one literal argument", () => {
	const dir = "/a b/it's/$HOME/line\nbreak";
	for (const template of ['printf %s {dir}', 'printf %s "{dir}"', "printf %s '{dir}'", 'printf %s --path="{dir}"']) {
		const plan = planLaunch({ ...DEFAULT_CONFIG, command: template, interactive: false }, { dir }, { shell: "/bin/sh" });
		assert.ok(!("error" in plan) && plan.kind === "takeover", template);
		const out = execFileSync(plan.file, plan.args, { encoding: "utf8" });
		assert.equal(out, template.includes("--path=") ? `--path=${dir}` : dir, template);
	}
});

test("placeholders in shell syntax outside simple arguments are refused", () => {
	for (const command of ['printf %s "prefix {dir}"', 'printf %s \\{dir}', 'printf %s "$({dir})"', 'echo x | echo {dir}', 'echo x # {dir}', '{dir} .']) {
		const plan = planLaunch({ ...DEFAULT_CONFIG, command }, { dir: "/a" }, {});
		assert.ok("error" in plan, command);
		assert.match(plan.error, /placeholder/);
	}
});

const target = { dir: "/r/fix", branch: "fix", repo: "/r/test" };
const zsh = { shell: "/bin/zsh" };

test("takeoverShellArgs: job control off for zsh and bash, other shells and -c passed through", () => {
	const rows: Array<[string, boolean, string[]]> = [
		["/bin/zsh", true, ["+m", "-ic", "et ."]],
		["/opt/homebrew/bin/zsh", true, ["+m", "-ic", "et ."]],
		["/bin/bash", true, ["-ic", "set +m; et ."]],
		["/bin/sh", true, ["-ic", "et ."]],
		["/usr/local/bin/fish", true, ["-ic", "et ."]],
		["/bin/zsh", false, ["-c", "et ."]],
		["/bin/bash", false, ["-c", "et ."]],
		["zsh-wrapper", true, ["-ic", "et ."]],
	];
	for (const [shell, interactive, expected] of rows) assert.deepEqual(takeoverShellArgs(shell, "et .", interactive), expected, `${shell} interactive=${interactive}`);
});

test("planLaunch: takeover and background run the command in the worktree through an interactive shell", () => {
	assert.deepEqual(planLaunch(DEFAULT_CONFIG, target, zsh), { kind: "takeover", file: "/bin/zsh", args: ["+m", "-ic", "et ."], cwd: "/r/fix" });
	assert.deepEqual(planLaunch({ ...DEFAULT_CONFIG, mode: "background", command: "emacsclient -n {dir}" }, target, zsh), {
		kind: "background", file: "/bin/zsh", args: ["-ic", "emacsclient -n '/r/fix'"], cwd: "/r/fix",
	});
});

test("planLaunch: shell choice: config, then $SHELL, then /bin/sh; interactive can be turned off", () => {
	const plan = (config: Partial<typeof DEFAULT_CONFIG>, env = {}) => planLaunch({ ...DEFAULT_CONFIG, ...config }, target, env);
	assert.deepEqual(plan({ shell: "/bin/bash" }, zsh), { kind: "takeover", file: "/bin/bash", args: ["-ic", "set +m; et ."], cwd: "/r/fix" });
	assert.deepEqual(plan({}, {}), { kind: "takeover", file: "/bin/sh", args: ["-ic", "et ."], cwd: "/r/fix" });
	assert.deepEqual(plan({ interactive: false }, zsh), { kind: "takeover", file: "/bin/zsh", args: ["-c", "et ."], cwd: "/r/fix" });
});

test("planLaunch: tmux modes split next to Pi's pane, or add a window after Pi's, wrapping the shell", () => {
	const env = { ...zsh, tmux: "/tmp/tmux-1/default,1,0", tmuxPane: "%3" };
	const wrapped = "'/bin/zsh' '-ic' 'et .'";
	assert.deepEqual(planLaunch({ ...DEFAULT_CONFIG, mode: "tmux-split" }, target, env), {
		kind: "tmux", args: ["split-window", "-h", "-t", "%3", "-c", "/r/fix", wrapped], cwd: "/r/fix",
	});
	assert.deepEqual(planLaunch({ ...DEFAULT_CONFIG, mode: "tmux-split", tmux: { split: "below", size: "30%" } }, target, env), {
		kind: "tmux", args: ["split-window", "-v", "-l", "30%", "-t", "%3", "-c", "/r/fix", wrapped], cwd: "/r/fix",
	});
	assert.deepEqual(planLaunch({ ...DEFAULT_CONFIG, mode: "tmux-window" }, target, env), {
		kind: "tmux", args: ["new-window", "-a", "-c", "/r/fix", wrapped], cwd: "/r/fix",
	}, "a pane id is never a window target");
});

test("planLaunch: the tmux command string runs the right thing when a shell reads it", () => {
	const plan = planLaunch({ ...DEFAULT_CONFIG, command: "printf %s {dir}", mode: "tmux-window", interactive: false }, { dir: "/a b/it's" }, { shell: "/bin/sh", tmux: "x" });
	assert.ok(!("error" in plan) && plan.kind === "tmux");
	const out = execFileSync("/bin/sh", ["-c", plan.args.at(-1) as string], { encoding: "utf8" });
	assert.equal(out, "/a b/it's");
});

test("planLaunch: tmux modes outside tmux refuse instead of guessing", () => {
	for (const mode of ["tmux-split", "tmux-window"] as const) {
		const plan = planLaunch({ ...DEFAULT_CONFIG, mode }, target, zsh);
		assert.ok("error" in plan);
		assert.match(plan.error, /needs tmux/);
	}
});

const hasTmux = spawnSync("tmux", ["-V"]).status === 0;

test("real tmux: both tmux plans run the command in the worktree", { skip: !hasTmux && "tmux not installed", timeout: 20_000 }, async (t) => {
	// An isolated server (-L) so the user's own tmux sessions are never touched.
	const socket = `pi-open-worktree-${process.pid}`;
	const tmux = (...args: string[]) => spawnSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-open-worktree-tmux-")));
	t.after(() => {
		tmux("kill-server");
		rmSync(dir, { recursive: true, force: true });
	});
	assert.equal(tmux("new-session", "-d", "-s", "pi", "sleep 30").status, 0);
	const pane = tmux("display-message", "-p", "-t", "pi", "#{pane_id}").stdout.trim();
	const env = { shell: "/bin/sh", tmux: "set", tmuxPane: pane };

	for (const [mode, file] of [["tmux-split", "split.txt"], ["tmux-window", "window.txt"]] as const) {
		const plan = planLaunch({ ...DEFAULT_CONFIG, mode, interactive: false, command: `pwd > ${file}` }, { dir }, env);
		assert.ok(!("error" in plan) && plan.kind === "tmux");
		const result = tmux(...plan.args);
		assert.equal(result.status, 0, `${mode}: ${result.stderr}`);
		const out = join(dir, file);
		for (let i = 0; i < 100 && !existsSync(out); i++) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(realpathSync(readFileSync(out, "utf8").trim()), dir, `${mode} ran in the worktree`);
	}
});
