export type AutonomyLevel = "ask" | "bounded";

export type LaunchMode = "split" | "window";

export type TerminalBackend = "tmux" | "rex";

export type TerminalSetting = TerminalBackend | "auto";

export type ChildStatus =
	| "queued"
	| "running"
	| "waiting"
	| "blocked"
	| "done"
	| "offline"
	| "failed"
	| "closed";

export type ReportStatus = "progress" | "done" | "blocked" | "question";

export type SendKind = "correction" | "answer" | "change";

export type MailKind = "report" | "correction" | "answer" | "change";

export interface CoordinatorConfig {
	maxRunningChildren: number;
	correctionRounds: number;
	maxAutomaticMessages: number;
	/**
	 * Silence (pane alive, no recorded activity) that tags a running child
	 * ` stalled`. 0 disables the check. See `docs/cadence-measurement.md`.
	 */
	stallAfterMs: number;
	launchMode: LaunchMode;
	terminal: TerminalSetting;
	rexBinary: string;
	confirmChildStarts: boolean;
	baseDir: string;
	guardedCommands: string[];
}

export interface RoleBinding {
	role: "coordinator" | "child";
	projectName: string;
	projectDir: string;
	childName?: string;
	sessionId: string;
}

export interface CoordinatorRecord {
	sessionId: string;
	sessionFile: string | null;
	cwd: string;
	boundAt: string;
	updatedAt: string;
}

export interface ChildRecord {
	name: string;
	handoffPath: string;
	handoffSha256: string;
	worktreePath: string;
	managedWorktree?: boolean;
	readOnly: boolean;
	baseSha: string;
	model?: string;
	thinking?: string;
	level: AutonomyLevel;
	maxRounds: number;
	roundsUsed: number;
	autoMessagesUsed: number;
	seenFindingIds: string[];
	status: ChildStatus;
	sessionId: string | null;
	sessionFile: string | null;
	tmuxPaneId: string | null;
	tmuxWindowId: string | null;
	rexSessionId?: string;
	lastReportStatus?: ReportStatus;
	lastReportSummary?: string;
	lastReportCommit?: string;
	lastReportPath?: string;
	lastError?: string;
	/**
	 * ISO time of the most recent stall episode flag (`child_stall_flagged`).
	 * Episode bookkeeping for the advisory stall tag: activity newer than this
	 * starts a new episode. Never touched by the stall write itself —
	 * `updatedAt` is the activity signal the rule compares against.
	 */
	stallFlaggedAt?: string;
	createdAt: string;
	updatedAt: string;
	closedAt?: string;
}

export interface ProjectState {
	version: 1;
	projectName: string;
	projectDir: string;
	paused: boolean;
	coordinator: CoordinatorRecord | null;
	children: Record<string, ChildRecord>;
	createdAt: string;
	updatedAt: string;
}

export interface MailMessage {
	id: string;
	kind: MailKind;
	from: string;
	to: string;
	createdAt: string;
	body: string;
	reportStatus?: ReportStatus;
	commit?: string;
	reportPath?: string;
	findingId?: string;
	acceptanceItem?: string;
	evidence?: string;
	handoffQuote?: string;
}

export interface LogEntry {
	ts: string;
	event: string;
	actor: string;
	child?: string;
	mailId?: string;
	details?: Record<string, unknown>;
}
