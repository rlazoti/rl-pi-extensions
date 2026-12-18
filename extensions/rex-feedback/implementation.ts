/**
 * rex-feedback — inline feedback for Rex, the tmux-feedback workflow without tmux.
 *
 * Capture: the freshest own-pane `terminal.selection_copied` event when the
 * server sends one, otherwise the macOS clipboard (`pbpaste`), which mouse
 * copy-on-selection, copy-mode yank and Cmd+C all write. Live measurement on
 * Rex 1.0.1 (2026-12-17): the event does not fire for any mouse copy, so the
 * clipboard is the working path today; the listener is the opportunistic
 * upgrade. The queue, editor, list and bundle semantics are shared with
 * tmux-feedback through `../feedback-core.js`; the /feedback-* command names
 * have exactly one owner at a time (see `shouldActivateTmuxFeedback` in
 * `../tmux-feedback/implementation.ts` and README.md).
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildFeedbackMessage,
  cloneNotes,
  formatNoteOption,
  MAX_NOTE_QUOTE_SNIPPET_CHARS,
  MAX_QUOTE_TITLE_CHARS,
  normalizeQuote,
  noteActionTitle,
  notesMatch,
  reconstructFeedbackState,
  singleLineSnippet,
  truncate,
  type FeedbackNote,
  type FeedbackState,
} from "../feedback-core.js";
import { blobReadArgs, parseEventLine } from "./events.js";

export const CUSTOM_TYPE = "rex-feedback";
const STATUS_KEY = "rex-feedback";
const REX_SOURCE_LABEL = "Rex scrollback";
const REX_APP_LABEL = "Rex";
export const CAPTURE_SHORTCUT = "alt+f";
const EDIT_FEEDBACK_ACTION = "Edit feedback";
const REMOVE_NOTE_ACTION = "Remove note";
const BACK_ACTION = "Back";
const EXEC_TIMEOUT_MS = 5_000;
/** Watchdog: probe the stream every 60 s; a line-free stream older than 150 s is stale. */
const DEFAULT_PING_INTERVAL_MS = 60_000;
const DEFAULT_STALE_AFTER_MS = 150_000;
/** One blob_read reply is at most 960 KiB; 16 pages is a 15 MiB selection ceiling. */
const MAX_BLOB_PAGES = 16;

interface FeedbackSnapshot extends FeedbackState {
  action: "snapshot";
}

type NotifyType = "info" | "warning" | "error";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (command: string, args: string[], options?: { timeout?: number }) => Promise<ExecResult>;

/** One live `rex events --json` connection, narrowed to what the listener uses. */
export interface RexEventStream {
  onLine(callback: (line: string) => void): void;
  onExit(callback: () => void): void;
  kill(): void;
}

export type SpawnEventsFn = (blockId: string) => RexEventStream | null;

// --- seams (null-gated, AGENTS.md "No ESM module mocking") ---

let envSource: () => Record<string, string | undefined> = () => process.env;
let spawnEventsOverride: SpawnEventsFn | null = null;
let timingOverride: { pingMs?: number; staleMs?: number } | null = null;

export function setEnvForTesting(source: (() => Record<string, string | undefined>) | null): void {
  envSource = source ?? (() => process.env);
}

export function setSpawnEventsForTesting(spawnEvents: SpawnEventsFn | null): void {
  spawnEventsOverride = spawnEvents;
}

export function setListenerTimingForTesting(timing: { pingMs?: number; staleMs?: number } | null): void {
  timingOverride = timing;
}

// --- host guard ---

/**
 * rex-feedback activates only inside Rex: `REX_BLOCK` names the pane every Rex
 * terminal exports. The /feedback-* names are shared with tmux-feedback, and
 * Pi gives a duplicated name to neither owner (`feedback-send:1` / `:2` only,
 * measured in 1.10.0 `resolveRegisteredCommands`) — the pair is mutually
 * exclusive by guard, so the bare names always reach exactly one.
 */
export function activeHost(env: Record<string, string | undefined>): boolean {
  return Boolean(env.REX_BLOCK);
}

function defaultSpawnEvents(blockId: string): RexEventStream | null {
  try {
    const child = spawn("rex", ["events", "-s", blockId, "--json"], { stdio: ["ignore", "pipe", "ignore"] });
    let lineCallback: ((line: string) => void) | undefined;
    let exitCallback: (() => void) | undefined;
    let notifiedExit = false;
    const notifyExit = () => {
      if (notifiedExit) return;
      notifiedExit = true;
      exitCallback?.();
    };
    if (child.stdout) {
      const reader = createInterface({ input: child.stdout });
      reader.on("line", (line) => lineCallback?.(line));
    }
    // A failed spawn (no `rex` on PATH) surfaces as "error", not "close".
    child.on("error", notifyExit);
    child.on("close", notifyExit);
    return {
      onLine: (callback) => {
        lineCallback = callback;
      },
      onExit: (callback) => {
        exitCallback = callback;
      },
      kill: () => {
        try {
          child.kill("SIGTERM");
        } catch {
          // already dead
        }
      },
    };
  } catch {
    return null;
  }
}

// --- listener (event stream + watchdog) ---

export interface EventsListener {
  stop(): void;
  /** Watchdog step: restart a stale stream, then ping the live one. Test-visible. */
  tick(): void;
  stats(): { restarts: number; lastActivityAt: number };
}

export interface EventsListenerDeps {
  blockId: string;
  exec: ExecFn;
  spawnEvents: SpawnEventsFn;
  now: () => number;
  setInterval: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (timer: ReturnType<typeof setInterval>) => void;
  pingMs: number;
  staleMs: number;
  onSelection: (text: string) => void;
}

/** `rex whoami --json` from a pane inside Rex names this pane's block. */
export async function liveRexBlockId(exec: ExecFn, env: Record<string, string | undefined>): Promise<string | null> {
  const blockId = env.REX_BLOCK;
  if (!blockId) return null;
  try {
    const result = await exec("rex", ["whoami", "--json"], { timeout: EXEC_TIMEOUT_MS });
    if (result.code !== 0) return null;
    const parsed: unknown = JSON.parse(result.stdout);
    const whoami = (parsed as { block_id?: unknown }).block_id;
    return whoami === blockId ? blockId : null;
  } catch {
    return null;
  }
}

/** Read one oversized selection back through `blob_read`, page by page until eof. */
export async function readSelectionBlob(exec: ExecFn, blockId: string, id: number): Promise<string> {
  let text = "";
  let offset = 0;
  for (let page = 0; page < MAX_BLOB_PAGES; page += 1) {
    const result = await exec("rex", ["block", "call", "-b", blockId, "blob_read", blobReadArgs(id, offset)], {
      timeout: EXEC_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `blob_read exited ${result.code}`);
    }
    const parsed: unknown = JSON.parse(result.stdout);
    const reply = parsed as { data?: unknown; eof?: unknown };
    if (typeof reply.data !== "string") throw new Error("blob_read returned no data");
    text += reply.data;
    if (reply.eof === true) return text;
    offset += Buffer.byteLength(reply.data, "utf8");
  }
  throw new Error(`blob_read did not reach eof within ${MAX_BLOB_PAGES} pages`);
}

/**
 * The event stream, kept alive. Two failures were measured on 2026-12-17 and
 * both are handled here: a long-lived connection can go silent while its
 * process and socket stay alive (restart), and the process can exit (restart).
 * The ping (`rex client list`) is observable on the stream as its own
 * connect/disconnect pair, so "no line in staleMs" really means "no delivery".
 */
export function startEventsListener(deps: EventsListenerDeps): EventsListener {
  let stopping = false;
  let generation = 0;
  let child: RexEventStream | null = null;
  let restarts = 0;
  let lastActivityAt = deps.now();

  const attach = () => {
    if (stopping) return;
    generation += 1;
    const myGeneration = generation;
    const stream = deps.spawnEvents(deps.blockId);
    child = stream;
    if (!stream) return; // spawn failed: the next tick retries
    stream.onLine((line) => {
      // Any delivered line — including the ping's own client pair — proves delivery.
      lastActivityAt = deps.now();
      const event = parseEventLine(line, deps.blockId);
      if (!event) return;
      if (event.kind === "selection") {
        deps.onSelection(event.text);
        return;
      }
      void readSelectionBlob(deps.exec, deps.blockId, event.id).then(
        (text) => deps.onSelection(text),
        () => {
          // Blob gone or unreadable: this event is dropped; the clipboard still covers the note.
        },
      );
    });
    stream.onExit(() => {
      // Only the current generation restarts; a restart() retires the old one first.
      if (stopping || myGeneration !== generation) return;
      restarts += 1;
      attach();
    });
  };

  const restart = () => {
    const old = child;
    child = null;
    generation += 1; // retire the old stream's onExit before killing it
    old?.kill();
    restarts += 1;
    attach();
  };

  const tick = () => {
    if (deps.now() - lastActivityAt > deps.staleMs) {
      lastActivityAt = deps.now(); // a restart attempt is not instantly "stale again"
      restart();
    }
    // The ping produces stream traffic on a live connection; fire-and-forget.
    void deps.exec("rex", ["client", "list"], { timeout: EXEC_TIMEOUT_MS }).catch(() => undefined);
  };

  attach();
  const timer = deps.setInterval(tick, deps.pingMs);

  return {
    stop: () => {
      stopping = true;
      deps.clearInterval(timer);
      generation += 1;
      child?.kill();
      child = null;
    },
    tick,
    stats: () => ({ restarts, lastActivityAt }),
  };
}

// --- extension ---

function notify(ctx: ExtensionContext, message: string, type: NotifyType = "info") {
  if (ctx.hasUI) {
    ctx.ui.notify(message, type);
  }
}

export default function rexFeedback(pi: ExtensionAPI) {
  const env = envSource();
  if (!activeHost(env)) return;

  const exec: ExecFn = (command, args, options) => pi.exec(command, args, options);

  let notes: FeedbackNote[] = [];
  let nextId = 1;
  let pendingQuote: string | null = null;
  let listener: EventsListener | null = null;

  const updateStatus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) return;
    ctx.ui.setStatus(STATUS_KEY, notes.length > 0 ? `rex feedback ${notes.length}` : undefined);
  };

  const reconstructState = (ctx: ExtensionContext) => {
    const state = reconstructFeedbackState(ctx.sessionManager.getBranch(), CUSTOM_TYPE);
    notes = cloneNotes(state.notes);
    nextId = state.nextId;
    updateStatus(ctx);
  };

  const appendSnapshot = (ctx: ExtensionContext) => {
    const snapshot: FeedbackSnapshot = {
      action: "snapshot",
      notes: cloneNotes(notes),
      nextId,
    };
    pi.appendEntry(CUSTOM_TYPE, snapshot);
    updateStatus(ctx);
  };

  const captureFeedback = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      notify(ctx, "/feedback-capture requires interactive mode", "error");
      return;
    }

    reconstructState(ctx);

    // Freshest event selection first, then the clipboard (the approved order).
    let quote = pendingQuote === null ? "" : normalizeQuote(pendingQuote);
    pendingQuote = null;

    if (!quote) {
      try {
        const clipboard = await exec("pbpaste", [], { timeout: EXEC_TIMEOUT_MS });
        if (clipboard.code !== 0) {
          throw new Error(clipboard.stderr.trim() || clipboard.stdout.trim() || `pbpaste exited ${clipboard.code}`);
        }
        quote = normalizeQuote(clipboard.stdout);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        notify(ctx, `Could not read the clipboard: ${detail}`, "error");
        return;
      }
    }

    if (!quote) {
      notify(
        ctx,
        "Nothing captured. Select text with the mouse (Copy on selection), copy-mode y, or Cmd+C — then /feedback-capture.",
        "warning",
      );
      return;
    }

    const title = `Feedback for: ${truncate(singleLineSnippet(quote), MAX_QUOTE_TITLE_CHARS)}`;
    const feedback = await ctx.ui.editor(title, "");
    const trimmedFeedback = feedback?.trim() ?? "";
    if (!trimmedFeedback) {
      notify(ctx, "Feedback cancelled", "info");
      return;
    }

    const note: FeedbackNote = {
      id: nextId++,
      quote,
      feedback: trimmedFeedback,
      createdAt: new Date().toISOString(),
    };

    notes = [...notes, note];
    appendSnapshot(ctx);
    notify(ctx, `Queued Rex feedback #${note.id}`, "info");
  };

  const sendFeedback = async (ctx: ExtensionContext) => {
    reconstructState(ctx);

    if (notes.length === 0) {
      notify(ctx, "No queued Rex feedback to send", "info");
      return;
    }

    const queuedNotes = cloneNotes(notes);
    const message = buildFeedbackMessage(queuedNotes, REX_SOURCE_LABEL);
    const busy = !ctx.isIdle();

    try {
      if (busy) {
        pi.sendUserMessage(message, { deliverAs: "followUp" });
      } else {
        pi.sendUserMessage(message);
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      notify(ctx, `Failed to send feedback: ${detail}`, "error");
      return;
    }

    notes = [];
    nextId = 1;
    appendSnapshot(ctx);
    notify(
      ctx,
      busy
        ? `Queued ${queuedNotes.length} feedback ${queuedNotes.length === 1 ? "note" : "notes"} as follow-up`
        : `Sent ${queuedNotes.length} feedback ${queuedNotes.length === 1 ? "note" : "notes"}`,
      "info",
    );
  };

  const listFeedback = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      notify(ctx, "/feedback-list requires interactive mode", "error");
      return;
    }

    reconstructState(ctx);

    while (true) {
      if (notes.length === 0) {
        notify(ctx, "No queued Rex feedback", "info");
        return;
      }

      const optionToId = new Map(notes.map((note) => [formatNoteOption(note), note.id]));
      const selectedOption = await ctx.ui.select("Queued Rex feedback", [...optionToId.keys()]);
      if (selectedOption === undefined) return;

      const selectedId = optionToId.get(selectedOption);
      const selectedNote = notes.find((note) => note.id === selectedId);
      if (!selectedNote) {
        notify(ctx, "Selected Rex feedback is no longer available", "warning");
        continue;
      }

      const selectedSnapshot = { ...selectedNote };

      while (true) {
        const currentNote = notes.find((note) => note.id === selectedSnapshot.id);
        if (!currentNote || !notesMatch(currentNote, selectedSnapshot)) {
          notify(ctx, `Rex feedback #${selectedSnapshot.id} changed. Reopen it and try again.`, "warning");
          break;
        }

        const action = await ctx.ui.select(noteActionTitle(REX_APP_LABEL, currentNote), [
          EDIT_FEEDBACK_ACTION,
          REMOVE_NOTE_ACTION,
          BACK_ACTION,
        ]);
        if (action === undefined || action === BACK_ACTION) break;

        if (action === EDIT_FEEDBACK_ACTION) {
          const original = { ...currentNote };
          const editedFeedback = await ctx.ui.editor(
            `${EDIT_FEEDBACK_ACTION} for Rex feedback #${original.id}: ${truncate(singleLineSnippet(original.quote), MAX_QUOTE_TITLE_CHARS)}`,
            original.feedback,
          );
          if (editedFeedback === undefined) {
            notify(ctx, "Feedback edit cancelled", "info");
            break;
          }

          const normalizedFeedback = normalizeQuote(editedFeedback);
          if (!normalizedFeedback) {
            notify(ctx, "Feedback edit cancelled", "info");
            break;
          }
          if (normalizedFeedback === normalizeQuote(original.feedback)) break;

          const noteIndex = notes.findIndex((note) => note.id === original.id && notesMatch(note, original));
          if (noteIndex === -1) {
            notify(ctx, `Rex feedback #${original.id} changed. Reopen it and try again.`, "warning");
            break;
          }

          notes = notes.map((note, index) => (index === noteIndex ? { ...note, feedback: normalizedFeedback } : note));
          appendSnapshot(ctx);
          notify(ctx, `Updated Rex feedback #${original.id}`, "info");
          break;
        }

        if (action === REMOVE_NOTE_ACTION) {
          const original = { ...currentNote };
          const confirmed = await ctx.ui.confirm(
            `Remove Rex feedback #${original.id}?`,
            `Remove the note for “${truncate(singleLineSnippet(original.quote), MAX_NOTE_QUOTE_SNIPPET_CHARS)}”?`,
          );
          if (!confirmed) continue;

          const noteIndex = notes.findIndex((note) => note.id === original.id && notesMatch(note, original));
          if (noteIndex === -1) {
            notify(ctx, `Rex feedback #${original.id} changed. Reopen it and try again.`, "warning");
            break;
          }

          notes = notes.filter((_note, index) => index !== noteIndex);
          appendSnapshot(ctx);
          notify(ctx, `Removed Rex feedback #${original.id}`, "info");
          break;
        }
      }
    }
  };

  const clearFeedback = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      notify(ctx, "/feedback-clear requires interactive mode", "error");
      return;
    }

    reconstructState(ctx);

    if (notes.length === 0) {
      notify(ctx, "No queued Rex feedback to clear", "info");
      return;
    }

    const ok = await ctx.ui.confirm(
      "Clear queued Rex feedback?",
      `Discard ${notes.length} queued feedback ${notes.length === 1 ? "note" : "notes"}?`,
    );
    if (!ok) return;

    notes = [];
    nextId = 1;
    appendSnapshot(ctx);
    notify(ctx, "Cleared queued Rex feedback", "info");
  };

  const feedbackHelpText = () =>
    [
      "Rex feedback workflow",
      "",
      "1. Read — pi generates a long answer. Scroll up in Rex to review it.",
      "2. Select — drag over the passage with the mouse (Settings > Terminal > Selection > Copy on selection must be on), or enter copy mode (shift+cmd+c) and press y to yank and exit. Both put the text on the clipboard.",
      "3. Capture — press Alt+F or run /feedback-capture. An editor opens with the quoted selection.",
      "4. Annotate — type your feedback and submit. Repeat for more notes.",
      "5. Manage (optional) — /feedback-list selects a queued note to edit its feedback or remove it.",
      "6. Send — /feedback-send delivers all remaining notes as one message.",
      "",
      "Commands",
      "- /feedback-capture: quote the latest Rex selection (event) or clipboard copy and queue feedback for it.",
      "- /feedback-send: send all queued feedback to the assistant.",
      "- /feedback-list: select a queued note to edit its feedback or remove it.",
      "- /feedback-clear: discard queued feedback notes.",
      "- /feedback-help: show this help.",
      "",
      "Capture order",
      "1. A terminal.selection_copied event from the Rex server, when the server sends one (on Rex 1.0.1 it does not — measured 2026-12-17, see README.md).",
      "2. The macOS clipboard (pbpaste), which mouse copy, copy-mode yank and Cmd+C all write.",
      "",
      "Caveats",
      "- Alt+F needs the Rex binding rex.bind(\"alt+f\", \"pane.send_key\", { key = \"alt+f\" }) on layouts where Option types characters (Canadian, French…); /feedback-capture works without it.",
      "- The event listener restarts itself: a stale connection or an exited listener is replaced within about two minutes.",
      "- Requires pi's interactive mode (TUI). It does not work in print mode (-p).",
      "- Outside Rex this extension registers nothing; tmux-feedback owns /feedback-* there.",
    ].join("\n");

  const showHelp = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      notify(ctx, "/feedback-help requires interactive mode", "error");
      return;
    }
    await ctx.ui.editor("Rex feedback help", feedbackHelpText());
  };

  const startListener = async (ctx: ExtensionContext) => {
    if (listener) return;
    const blockId = await liveRexBlockId(exec, envSource());
    if (!blockId) {
      notify(ctx, "Rex event stream not available; /feedback-capture will read the clipboard", "info");
      return;
    }
    const timing = timingOverride ?? {};
    listener = startEventsListener({
      blockId,
      exec,
      spawnEvents: spawnEventsOverride ?? defaultSpawnEvents,
      now: () => Date.now(),
      setInterval: (callback, ms) => {
        const timer = setInterval(callback, ms);
        timer.unref?.(); // never hold the process open for a watchdog
        return timer;
      },
      clearInterval: (timer) => clearInterval(timer),
      pingMs: timing.pingMs ?? DEFAULT_PING_INTERVAL_MS,
      staleMs: timing.staleMs ?? DEFAULT_STALE_AFTER_MS,
      onSelection: (text) => {
        const normalized = normalizeQuote(text);
        // A whitespace selection overwrites nothing; a real one wins immediately.
        if (normalized) pendingQuote = text;
      },
    });
  };

  pi.on("session_start", async (_event, ctx) => {
    reconstructState(ctx);
    await startListener(ctx);
  });
  pi.on("session_tree", async (_event, ctx) => reconstructState(ctx));
  pi.on("session_shutdown", async () => {
    listener?.stop();
    listener = null;
  });

  pi.registerCommand("feedback-capture", {
    description: "Quote the latest Rex selection or clipboard copy and queue feedback for it",
    handler: async (_args, ctx) => captureFeedback(ctx),
  });

  pi.registerCommand("feedback-send", {
    description: "Send all queued Rex feedback as one user message",
    handler: async (_args, ctx) => sendFeedback(ctx),
  });

  pi.registerCommand("feedback-list", {
    description: "Edit or remove queued Rex feedback notes",
    handler: async (_args, ctx) => listFeedback(ctx),
  });

  pi.registerCommand("feedback-clear", {
    description: "Clear queued Rex feedback notes after confirmation",
    handler: async (_args, ctx) => clearFeedback(ctx),
  });

  pi.registerCommand("feedback-help", {
    description: "Show the Rex feedback workflow, capture order and caveats",
    handler: async (_args, ctx) => showHelp(ctx),
  });

  pi.registerShortcut(CAPTURE_SHORTCUT, {
    description: "Capture the latest Rex selection or clipboard copy as feedback",
    handler: async (ctx) => captureFeedback(ctx),
  });
}
