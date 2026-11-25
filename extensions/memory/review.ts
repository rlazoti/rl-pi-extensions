import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { MEMORY_ROOT, writeBankFile } from "./bank.js";
import { capFile } from "./caps.js";
import { resolveBankPath } from "./paths.js";
import { withheldShare } from "./search.js";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const EPOCH_MONDAY = 4 * DAY;
const BATCH_SIZE = 8;
const MAX_NOTE_BYTES = 64 * 1024;
const REVIEW_DIR = ".review";
const IDLE_DELAY_MS = 500;
const weekOf = (ms: number) => Math.floor((ms - EPOCH_MONDAY) / WEEK);

interface Finding {
	path: string;
	kind: "injection-cut" | "injection-withheld" | "runtime-contradiction" | "not-reviewed";
	evidence: string;
	line?: number;
}
interface Report {
	week: number;
	checkedAt: string;
	cursor: string | null;
	sampled: string[];
	findings: Finding[];
}

function reviewDir(): string {
	const dir = resolveBankPath(MEMORY_ROOT, REVIEW_DIR);
	if (!dir) throw new Error("Unsafe memory review directory");
	return dir.full;
}

function reportWeeks(dir: string): number[] {
	try {
		return fs.readdirSync(dir).flatMap((name) => {
			const match = /^week-(\d+)\.json$/.exec(name);
			return match ? [Number(match[1])] : [];
		}).filter(Number.isSafeInteger).sort((a, b) => b - a);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

const reportRel = (week: number) => `${REVIEW_DIR}/week-${week}.json`;

function reportPath(week: number): string {
	const file = resolveBankPath(MEMORY_ROOT, reportRel(week));
	if (!file) throw new Error("Unsafe memory review report path");
	return file.full;
}

function readReport(week: number): Report | null {
	const file = reportPath(week);
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_NOTE_BYTES) return null;
		const report = JSON.parse(fs.readFileSync(file, "utf8"));
		return report?.week === week && typeof report.checkedAt === "string" &&
			(report.cursor === null || typeof report.cursor === "string") &&
			Array.isArray(report.sampled) && Array.isArray(report.findings) ? report : null;
	} catch (error) {
		if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

function latestReport(before = Infinity): Report | null {
	for (const week of reportWeeks(reviewDir())) {
		if (week >= before) continue;
		const report = readReport(week);
		if (report) return report;
	}
	return null;
}

function loadedPaths(): string[] {
	const full = path.dirname(fs.realpathSync(fileURLToPath(new URL("./index.ts", import.meta.url))));
	const parent = path.dirname(full);
	return path.basename(parent) === "extensions"
		? [full, `${path.basename(path.dirname(parent))}/extensions/${path.basename(full)}`]
		: [full];
}

function findingsFor(rel: string, text: string, loaded: string[]): Finding[] {
	const result: Finding[] = [];
	const capped = capFile(text);
	if (capped.cut) {
		const { skipWhole } = withheldShare(text.length, capped.hiddenChars);
		result.push({ path: rel, kind: skipWhole ? "injection-withheld" : "injection-cut",
			evidence: `The current injection caps omit ${capped.hiddenChars} of ${text.length} characters${skipWhole ? "; only the name is sent" : ""}.` });
	}

	let fence: string | undefined;
	for (const [i, line] of text.split("\n").entries()) {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (marker) {
			if (!fence) fence = marker[1];
			else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
			continue;
		}
		if (fence || /^(?:\t| {4})/.test(line)) continue;
		if (/^#{1,6}\s+Source\s*$/i.test(line)) break;
		const claim = /^ {0,3}(?:[-*+] )?`memory`\s+\(`([^`]+)`\)\s+is\s+(?:\*\*not enabled\*\*|not enabled)(?:[\s.,;:—]|$)/i.exec(line);
		if (claim && loaded.includes(claim[1])) {
			result.push({ path: rel, kind: "runtime-contradiction", line: i + 1,
				evidence: `The note says ${claim[1]} is not enabled; this Pi session is running the memory extension from that checkout.` });
			break;
		}
	}
	return result;
}

async function readNote(rel: string): Promise<string | null> {
	const file = resolveBankPath(MEMORY_ROOT, rel);
	if (!file) return null;
	const handle = await fs.promises.open(file.full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || stat.size > MAX_NOTE_BYTES) return null;
		const buffer = Buffer.alloc(Math.min(stat.size + 1, MAX_NOTE_BYTES + 1));
		let size = 0;
		while (size < buffer.length) {
			const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
			if (bytesRead === 0) break;
			size += bytesRead;
		}
		return size !== stat.size ? null : buffer.toString("utf8", 0, size);
	} finally { await handle.close(); }
}

export async function runMemoryReview(knowledgePaths: () => string[], idle: () => boolean, now = Date.now): Promise<boolean> {
	if (!idle()) return false;
	const started = now();
	const week = weekOf(started);
	const dir = reviewDir();
	const file = reportPath(week);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		// The filename is also the exclusive claim. A hard exit leaves an empty
		// slot for this week, never a permanent lock for subsequent reviews.
		fs.closeSync(fs.openSync(file, "wx", 0o600));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return readReport(week) !== null;
		throw error;
	}
	let saved = false;
	try {
		const cursor = latestReport(week)?.cursor;
		const paths = knowledgePaths().filter((rel) => rel.startsWith("knowledge/")).sort();
		const start = cursor ? paths.findIndex((rel) => rel > cursor) : 0;
		const offset = start < 0 ? 0 : start;
		const batch = [...paths.slice(offset, offset + BATCH_SIZE)];
		batch.push(...paths.slice(0, Math.min(offset, BATCH_SIZE - batch.length)));
		const report: Report = { week, checkedAt: new Date(started).toISOString(), cursor: batch.at(-1) ?? null, sampled: batch, findings: [] };
		const loaded = loadedPaths();
		for (const rel of batch) {
			if (!idle()) return false;
			let text: string | null;
			try { text = await readNote(rel); }
			catch (error) {
				report.findings.push({ path: rel, kind: "not-reviewed", evidence: `Could not read the indexed note (${(error as NodeJS.ErrnoException).code ?? "read failed"}).` });
				continue;
			}
			if (text === null) report.findings.push({ path: rel, kind: "not-reviewed", evidence: "The indexed note is unsafe, changed size during the read, or exceeds the 64 KiB review limit." });
			else report.findings.push(...findingsFor(rel, text, loaded));
		}
		if (!idle() || weekOf(now()) !== week) return false;
		writeBankFile(reportRel(week), JSON.stringify(report, null, 2) + "\n");
		saved = true;
		for (const old of reportWeeks(dir).filter((n) => n < week).slice(1)) fs.rmSync(reportPath(old), { force: true });
		return true;
	} finally { if (!saved) fs.rmSync(file, { force: true }); }
}

export class MemoryReviewer {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private busy = false;
	private finishedWeek: number | undefined;
	private generation = 0;
	private error: string | undefined;

	constructor(private knowledgePaths: () => string[]) {}

	schedule(idle: () => boolean): void {
		if (this.timer || this.busy || this.finishedWeek === weekOf(Date.now())) return;
		const generation = this.generation;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (!idle()) return;
			this.busy = true;
			const week = weekOf(Date.now());
			void runMemoryReview(this.knowledgePaths, () => this.generation === generation && idle())
				.then((done) => { if (done) this.finishedWeek = week; this.error = undefined; })
				.catch((error) => { this.error = String(error); })
				.finally(() => { this.busy = false; });
		}, IDLE_DELAY_MS);
		this.timer.unref?.();
	}

	cancel(): void {
		this.generation++;
		clearTimeout(this.timer);
		this.timer = undefined;
	}

	status(): string {
		if (this.error) return `weekly review failed: ${this.error}`;
		try {
			const report = latestReport();
			return report ? `weekly review: ${report.checkedAt.slice(0, 10)}, ${report.sampled.length} sampled, ${report.findings.length} findings (${REVIEW_DIR}/week-${report.week}.json)`
				: "weekly review: no completed pass yet";
		} catch (error) { return `weekly review report unavailable: ${String(error)}`; }
	}
}
