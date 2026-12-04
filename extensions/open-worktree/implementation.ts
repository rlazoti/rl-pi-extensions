import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { configPath, loadConfig } from "./config.js";
import { inferWorkspace } from "./infer.js";
import { planLaunch, type LaunchPlan, type Target } from "./launch.js";
import { LOST_TERMINAL_HINT, reclaimTerminal, type ReclaimOutcome } from "./terminal.js";
import {
	branchExists, chooseGuess, listWorktrees, markDirty, openDirIn, refusal, subdirWithin, toplevelOf,
	type GitRunner, type Worktree,
} from "./worktrees.js";

/**
 * /inspect and ctrl+alt+e: open the configured command in the worktree this
 * session worked in. Pi's cwd never moves, so the target is inferred from the
 * session's tool calls and confirmed in a picker when there is a choice.
 *
 * /inspect-changes and ctrl+alt+g: the same worktree, opened with
 * `changesCommand` (magit-status by default) to review what changed there.
 */

export const COMMAND = "inspect";
export const SHORTCUT = "ctrl+alt+e";
export const CHANGES_COMMAND = "inspect-changes";
export const CHANGES_SHORTCUT = "ctrl+alt+g";

/** What a press asks for: browse the files, or review the changes. */
type Action = "files" | "changes";
const PREFIX = "open-worktree";
/** How many inferred directories to resolve with git before giving up on older ones. */
const CANDIDATE_LIMIT = 25;

export interface TerminalResult {
	status: number | null;
	error?: Error;
}

interface TakeoverResult extends TerminalResult {
	terminal?: ReclaimOutcome;
}

export interface Deps {
	agentDir: () => string;
	env: () => NodeJS.ProcessEnv;
	home: () => string;
	readConfig?: (path: string) => string;
	/** Git runner; defaults to one built on `pi.exec`. */
	git?: GitRunner;
	/** Run a program attached to this terminal and wait for it (takeover). */
	runInTerminal: (file: string, args: string[], cwd: string) => TerminalResult;
	/** Start a program detached; resolves once it has started or failed to. */
	startDetached: (file: string, args: string[], cwd: string) => Promise<{ error?: Error }>;
	/** Run tmux; defaults to `pi.exec`. */
	tmux?: (args: string[], cwd: string) => Promise<{ code: number; stderr: string }>;
	clearScreen: () => void;
	/** Make Pi's process group the terminal's foreground again after takeover. */
	reclaimTerminal: () => ReclaimOutcome;
	/** Write to the terminal while Pi's UI is stopped. */
	writeTerminal: (text: string) => void;
}

const defaultDeps: Deps = {
	agentDir: getAgentDir,
	env: () => process.env,
	home: homedir,
	runInTerminal: (file, args, cwd) => {
		const result = spawnSync(file, args, { cwd, stdio: "inherit", env: process.env });
		return { status: result.status, error: result.error };
	},
	startDetached: (file, args, cwd) =>
		new Promise((resolve) => {
			const child = spawn(file, args, { cwd, detached: true, stdio: "ignore", env: process.env });
			child.once("error", (error) => resolve({ error }));
			child.once("spawn", () => {
				child.unref();
				resolve({});
			});
		}),
	clearScreen: () => process.stdout.write("\x1b[2J\x1b[H"),
	reclaimTerminal: () => reclaimTerminal(process.stdin.isTTY === true),
	writeTerminal: (text) => process.stderr.write(text),
};

/** Make untrusted text (paths, branch names, stderr) safe for one terminal row. */
export function display(value: string, limit = 160): string {
	const safe = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => (char === "\n" ? "\\n" : char === "\t" ? "\\t" : "?"));
	const chars = [...safe];
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : safe;
}

function tildify(path: string, home: string): string {
	return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

export function worktreeLabel(worktree: Worktree, home: string, guess: boolean): string {
	const branch = worktree.branch ?? (worktree.detached ? "(detached)" : "(no branch)");
	const marks = [
		worktree.dirty === true ? "modified" : undefined,
		worktree.locked ? "locked" : undefined,
	].filter(Boolean);
	const tail = marks.length > 0 ? `  • ${marks.join(", ")}` : "";
	return display(`${branch}  ${tildify(worktree.path, home)}${tail}${guess ? "  ← last touched" : ""}`, 200);
}

function piGit(exec: ExtensionAPI["exec"]): GitRunner {
	return async (args, cwd, timeoutMs = 5000) => {
		const result = await exec("git", ["--no-pager", "--no-optional-locks", "-c", "core.fsmonitor=false", ...args], {
			cwd,
			timeout: timeoutMs,
			maxBuffer: 1024 * 1024,
		});
		return { code: result.code, stdout: result.stdout, stderr: result.stderr, killed: result.killed };
	};
}

export function createExtension(overrides: Partial<Deps> = {}) {
	// An override left undefined keeps the default rather than erasing it.
	const given = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
	const deps: Deps = { ...defaultDeps, ...given };

	return function openWorktree(pi: ExtensionAPI): void {
		const git = deps.git ?? piGit(pi.exec);
		const tmux = deps.tmux ?? (async (args: string[], cwd: string) => {
			const result = await pi.exec("tmux", args, { cwd, timeout: 5000 });
			return { code: result.code, stderr: result.stderr };
		});
		let running = false;
		let lastWarning: string | undefined;

		const notify = (ctx: ExtensionContext, message: string, level: "info" | "warning" | "error" = "info") =>
			ctx.ui.notify(`${PREFIX}: ${message}`, level);

		async function execute(ctx: ExtensionContext, plan: LaunchPlan): Promise<void> {
			if (plan.kind === "takeover") {
				if (ctx.mode !== "tui") {
					notify(ctx, "mode takeover needs Pi's terminal UI; use tmux-split, tmux-window or background here.", "warning");
					return;
				}
				const result = await ctx.ui.custom<TakeoverResult>((tui, _theme, _keybindings, done) => {
					let outcome: TakeoverResult = { status: null };
					tui.stop();
					try {
						deps.clearScreen();
						outcome = deps.runInTerminal(plan.file, plan.args, plan.cwd);
					} catch (error) {
						outcome = { status: null, error: error instanceof Error ? error : new Error(String(error)) };
					} finally {
						// Before tui.start(): its terminal mode change is what stops a
						// Pi that no longer owns the terminal.
						let terminal: ReclaimOutcome;
						try {
							terminal = deps.reclaimTerminal();
						} catch {
							terminal = "unavailable";
						}
						outcome = { ...outcome, terminal };
						if (terminal === "failed") {
							try {
								deps.writeTerminal(LOST_TERMINAL_HINT);
							} catch {
								// The hint is best effort; the notification below repeats it.
							}
						}
						tui.start();
						tui.requestRender(true);
					}
					done(outcome);
					return { render: () => [], invalidate: () => {} };
				});
				if (result?.terminal === "reclaimed") notify(ctx, `took the terminal back from ${display(plan.file)}, which left it in another process group`);
				else if (result?.terminal === "failed") notify(ctx, "could not take the terminal back after the command; if Pi was suspended, `fg` resumed it", "warning");
				if (result?.error) notify(ctx, `could not run ${display(plan.file)}: ${display(result.error.message)}`, "warning");
				else if (result && result.status !== 0) {
					const hint = result.status === 127 ? " (command not found; check `command` and `shell`)" : "";
					notify(ctx, `command exited with code ${result.status ?? "unknown"}${hint}`, "warning");
				}
				return;
			}
			if (plan.kind === "tmux") {
				const result = await tmux(plan.args, plan.cwd);
				if (result.code !== 0) notify(ctx, `tmux failed: ${display(result.stderr.trim() || `exit ${result.code}`)}`, "warning");
				return;
			}
			const started = await deps.startDetached(plan.file, plan.args, plan.cwd);
			if (started.error) notify(ctx, `could not start ${display(plan.file)}: ${display(started.error.message)}`, "warning");
		}

		async function run(ctx: ExtensionContext, action: Action): Promise<void> {
			if (running) return;
			if (!ctx.hasUI) return;
			running = true;
			try {
				const { config, warning } = loadConfig(configPath(deps.agentDir()), deps.readConfig);
				if (warning && warning !== lastWarning) notify(ctx, display(warning, 400), "warning");
				lastWarning = warning;
				const env = deps.env();
				const home = deps.home();
				const launchEnv = { tmux: env.TMUX, tmuxPane: env.TMUX_PANE, shell: env.SHELL };

				const command = action === "changes" ? config.changesCommand : config.command;
				const launch = async (target: Target) => {
					const plan = planLaunch({ ...config, command }, target, launchEnv);
					if ("error" in plan) notify(ctx, plan.error, "warning");
					else await execute(ctx, plan);
				};

				const inference = inferWorkspace(ctx.sessionManager.getBranch(), ctx.cwd, home);
				const candidateTops: string[] = [];
				for (const dir of inference.dirs.slice(0, CANDIDATE_LIMIT)) {
					const top = await toplevelOf(git, dir);
					if (top && !candidateTops.includes(top)) candidateTops.push(top);
				}
				const cwdTop = await toplevelOf(git, ctx.cwd);
				const repoDir = candidateTops[0] ?? cwdTop;
				if (!repoDir) {
					if (action === "changes") {
						notify(ctx, "no git worktree found for this session, so there are no changes to review", "warning");
						return;
					}
					notify(ctx, `no git worktree found for this session; opening ${display(tildify(ctx.cwd, home))}`);
					await launch({ dir: ctx.cwd });
					return;
				}

				const repoWorktrees = await listWorktrees(git, repoDir);
				const contains = (worktrees: Worktree[], top: string) => worktrees.some((worktree) => worktree.path === top);
				const openable = (worktrees: Worktree[]) => worktrees.filter((worktree) => !worktree.prunable);
				let branchPath: string | undefined;
				let branchWorktrees: Worktree[] = [];
				if (inference.branch) {
					const intent = inference.branch;
					const branchTop = intent.dir === ctx.cwd ? cwdTop : await toplevelOf(git, intent.dir);
					if (branchTop) {
						branchWorktrees = contains(repoWorktrees, branchTop) ? repoWorktrees : await listWorktrees(git, branchTop);
						const available = openable(branchWorktrees);
						const exists = await branchExists(git, branchTop, intent.branch);
						const refused = refusal(intent, available, exists);
						if (refused) {
							notify(ctx, display(refused, 400), "warning");
							return;
						}
						branchPath = available.find((worktree) => worktree.branch === intent.branch)?.path;
					}
				}
				// Pi's own repository too, when the work happened in another one.
				let otherWorktrees: Worktree[] = [];
				if (cwdTop && !contains(repoWorktrees, cwdTop)) {
					otherWorktrees = contains(branchWorktrees, cwdTop) ? branchWorktrees : await listWorktrees(git, cwdTop).catch(() => []);
				}
				const all = await markDirty(git, [...openable(repoWorktrees), ...openable(otherWorktrees)]);
				const guess = chooseGuess(all, candidateTops, branchPath, cwdTop);
				if (!guess) {
					notify(ctx, "the repository has no worktree that can be opened", "warning");
					return;
				}

				// Pi's place inside its own worktree (World: areas/platforms/banking),
				// carried into whichever worktree of that repository is opened.
				const cwdWorktrees = cwdTop ? (contains(repoWorktrees, cwdTop) ? repoWorktrees : otherWorktrees) : [];
				const subdir = cwdTop ? subdirWithin(cwdTop, ctx.cwd) : undefined;

				let chosen = guess;
				if (all.length > 1) {
					const ordered = [guess, ...all.filter((worktree) => worktree.path !== guess.path)];
					const labels = ordered.map((worktree) => worktreeLabel(worktree, home, worktree.path === guess.path));
					const title = action === "changes"
						? "Review changes in which worktree?"
						: subdir ? `Open which worktree? Opens ${display(subdir)} where it exists.` : "Open which worktree?";
					const picked = await ctx.ui.select(title, labels);
					if (picked === undefined) return;
					const index = labels.indexOf(picked);
					if (index === -1) return;
					chosen = ordered[index] as Worktree;
				}

				const dir = contains(cwdWorktrees, chosen.path) ? openDirIn(chosen.path, subdir) : chosen.path;
				if (all.length <= 1) {
					const inside = dir === chosen.path ? "" : ` in ${display(subdir ?? "")}`;
					const verb = action === "changes" ? "reviewing changes in" : "opening";
					notify(ctx, `${verb} ${worktreeLabel(guess, home, false)}${action === "changes" ? "" : inside}`);
				}
				const repo = (repoWorktrees.some((worktree) => worktree.path === chosen.path) ? repoWorktrees : otherWorktrees)[0]?.path;
				await launch({ dir, worktree: chosen.path, branch: chosen.branch, repo });
			} catch (error) {
				notify(ctx, display(error instanceof Error ? error.message : String(error), 300), "warning");
			} finally {
				running = false;
			}
		}

		pi.registerCommand(COMMAND, {
			description: "Open the configured editor in the worktree this session worked in",
			handler: async (_args, ctx) => run(ctx, "files"),
		});
		pi.registerShortcut(SHORTCUT, {
			description: "Open the session's worktree in the configured editor",
			handler: async (ctx) => run(ctx, "files"),
		});
		pi.registerCommand(CHANGES_COMMAND, {
			description: "Review the changes in the worktree this session worked in (changesCommand, magit-status by default)",
			handler: async (_args, ctx) => run(ctx, "changes"),
		});
		pi.registerShortcut(CHANGES_SHORTCUT, {
			description: "Review the session's worktree changes",
			handler: async (ctx) => run(ctx, "changes"),
		});
	};
}

export default createExtension();
