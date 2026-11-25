import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { MEMORY_ROOT } from "./bank.ts";
import memoryExtension from "./index.ts";
import { runMemoryReview } from "./review.ts";

const MONDAY = Date.parse("2026-11-23T12:00:00Z");
const WEEK = 7 * 86_400_000;
const dir = path.join(MEMORY_ROOT, ".review");
const write = (rel: string, body: string) => fs.writeFileSync(path.join(MEMORY_ROOT, rel), body);
const read = (rel: string) => fs.readFileSync(path.join(MEMORY_ROOT, rel), "utf8");
const indexed = () => fs.readdirSync(path.join(MEMORY_ROOT, "knowledge")).map((name) => `knowledge/${name}`);
const attempt = (when = MONDAY, idle = () => true) => runMemoryReview(indexed, idle, () => when);
const reports = () => fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
const latest = () => JSON.parse(fs.readFileSync(path.join(dir, reports().at(-1)!), "utf8"));
const checkout = path.basename(fileURLToPath(new URL("../../", import.meta.url)));
const disabledClaim = `\`memory\` (\`${checkout}/extensions/memory\`) is **not enabled** — no symlink.`;

beforeEach(() => {
	for (const name of fs.readdirSync(MEMORY_ROOT)) fs.rmSync(path.join(MEMORY_ROOT, name), { recursive: true, force: true });
	fs.mkdirSync(path.join(MEMORY_ROOT, "knowledge"));
});
afterEach(() => { vi.useRealTimers(); });

it("finds an explicit stale claim about this running checkout, not a quotation, other checkout, or valid rule", async () => {
	const stale = `# Historical memory comparison\n\n${disabledClaim}\n\n## Source\n- Recorded before migration.\n`;
	const valid = "# Filesystem boundaries\n\nReject symlinks below the root; the configured root may itself be a symlink.\n";
	write("knowledge/comparison.md", stale);
	write("knowledge/boundaries.md", valid);
	write("knowledge/other-checkout.md", disabledClaim.replace(checkout, "other-checkout"));
	write("knowledge/examples.md", `# Quotation examples\n\n> ${disabledClaim}\n\n~~~markdown\n${disabledClaim}\n~~~\n\n## Source\n${disabledClaim}\n`);
	await expect(attempt()).resolves.toBe(true);
	expect(latest().findings).toEqual([expect.objectContaining({ path: "knowledge/comparison.md", line: 3, kind: "runtime-contradiction" })]);
	expect(read("knowledge/comparison.md")).toBe(stale);
	expect(read("knowledge/boundaries.md")).toBe(valid);
});

it("does not treat tolerated size, actual truncation, withholding and skipped reads as the same thing", async () => {
	write("knowledge/uncut.md", "x".repeat(6200));
	write("knowledge/cut.md", "x".repeat(6600));
	write("knowledge/withheld.md", "x".repeat(12_100));
	write("knowledge/oversized.md", "x".repeat(65_537));
	await attempt();
	expect(latest().findings.map((f: { path: string; kind: string }) => [f.path, f.kind])).toEqual([
		["knowledge/cut.md", "injection-cut"], ["knowledge/oversized.md", "not-reviewed"], ["knowledge/withheld.md", "injection-withheld"],
	]);
});

it("shares an exclusive weekly slot, rotates unchanged notes and keeps only two completed weekly slots", async () => {
	for (let i = 0; i < 10; i++) write(`knowledge/${i}.md`, `# ${i}\n`);
	await Promise.all([attempt(), attempt()]);
	const first = latest();
	expect(first.sampled).toEqual(indexed().sort().slice(0, 8));
	await attempt(MONDAY + 3 * 86_400_000);
	expect(reports()).toHaveLength(1);
	expect(latest()).toEqual(first);
	await attempt(MONDAY + WEEK);
	expect(latest().sampled).toEqual(["knowledge/8.md", "knowledge/9.md", ...first.sampled.slice(0, 6)]);
	await attempt(MONDAY + 2 * WEEK);
	expect(reports()).toHaveLength(2);
	expect(latest().checkedAt).toBe(new Date(MONDAY + 2 * WEEK).toISOString());
});

it("releases a cancelled pass for another idle session and recovers in the next week after a crash", async () => {
	write("knowledge/note.md", "# An unchanged note\n");
	let checks = 0;
	await expect(attempt(MONDAY, () => ++checks < 3)).resolves.toBe(false);
	expect(reports()).toEqual([]);
	await attempt();
	const file = reports()[0];
	fs.truncateSync(path.join(dir, file)); // a process that died after the exclusive claim
	await expect(attempt()).resolves.toBe(false);
	expect(fs.statSync(path.join(dir, file)).size).toBe(0);
	await expect(attempt(MONDAY + WEEK)).resolves.toBe(true);
	expect(latest().sampled).toEqual(["knowledge/note.md"]);
});

it("rejects a symlinked report directory without writing to its destination", async () => {
	const outside = fs.mkdtempSync(path.join(path.dirname(MEMORY_ROOT), "fake-review-"));
	try {
		fs.symlinkSync(outside, dir, "dir");
		await expect(attempt()).rejects.toThrow("Unsafe memory review directory");
		expect(fs.readdirSync(outside)).toEqual([]);
	} finally { fs.rmSync(outside, { recursive: true, force: true }); }
});

it("schedules only for opted-in interactive idle time and cancels a pending run on shutdown", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
	vi.setSystemTime(MONDAY);
	write("knowledge/note.md", "# Note\n");
	const hooks = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const notices: string[] = [];
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
	memoryExtension({
		on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => hooks.set(name, fn),
		registerTool() {},
		registerCommand: (name: string, command: { handler: (args: string, ctx: unknown) => Promise<void> }) => commands.set(name, command),
	} as unknown as ExtensionAPI);
	let idle = true;
	const ctx = { mode: "tui", isIdle: () => idle, cwd: MEMORY_ROOT, ui: { notify: (message: string) => notices.push(message) } };
	const start = (review: string, mode = "tui") => {
		write("config.json", JSON.stringify({ log: false, search: { semantic: "off" }, maintenance: { review } }));
		return hooks.get("session_start")!({}, { ...ctx, mode });
	};
	await start("off");
	await vi.advanceTimersByTimeAsync(1000);
	await start("report", "rpc");
	await vi.advanceTimersByTimeAsync(1000);
	await start("report");
	await hooks.get("session_shutdown")!({}, ctx);
	await vi.advanceTimersByTimeAsync(1000);
	expect(fs.existsSync(dir)).toBe(false);

	idle = false;
	await start("report");
	await vi.advanceTimersByTimeAsync(1000);
	expect(fs.existsSync(dir)).toBe(false);
	idle = true;
	hooks.get("agent_settled")!({}, ctx);
	await vi.waitFor(() => expect(latest().sampled).toEqual(["knowledge/note.md"]));
	await hooks.get("session_shutdown")!({}, ctx);
	expect(notices.filter((msg) => /weekly review/i.test(msg))).toEqual([]);
	await commands.get("memory")!.handler("status", ctx);
	expect(notices.at(-1)).toContain(`weekly review: 2026-11-23, 1 sampled, 0 findings (.review/${reports()[0]})`);
});
