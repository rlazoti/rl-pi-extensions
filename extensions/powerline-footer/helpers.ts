/**
 * Pure helper functions for powerline-footer. All I/O is isolated behind
 * injectable `settingsPath`/`stashHistoryPath` arguments so tests can point
 * them at temp directories without touching the user's real settings.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { visibleWidth } from "@earendil-works/pi-tui";
import type {
  DevRootSettings,
  DevTreeNameMode,
  SegmentContext,
  StatusLinePreset,
  StatusLineSegmentId,
} from "./types.js";
import { PRESETS } from "./presets.js";
import { renderSegment } from "./segments.js";
import { getSeparator } from "./separators.js";
import { getFgAnsiCode, ansi } from "./colors.js";

// ═══════════════════════════════════════════════════════════════════════════
// Constants
// ═══════════════════════════════════════════════════════════════════════════

export interface PowerlineShortcuts {
  stashHistory: string;
  copyEditor: string;
  cutEditor: string;
  profileCycle: string;
  profileSelect: string;
}

export type PowerlineShortcutKey = keyof PowerlineShortcuts;

export const STASH_HISTORY_LIMIT = 12;
export const STASH_PREVIEW_WIDTH = 72;
export const PROMPT_HISTORY_LIMIT = 100;

export const DEFAULT_SHORTCUTS: PowerlineShortcuts = {
  stashHistory: "ctrl+alt+h",
  copyEditor: "ctrl+alt+c",
  cutEditor: "ctrl+alt+x",
  profileCycle: "alt+shift+tab",
  profileSelect: "ctrl+alt+m",
};
export const SHORTCUT_KEYS: PowerlineShortcutKey[] = [
  "stashHistory",
  "copyEditor",
  "cutEditor",
  "profileCycle",
  "profileSelect",
];
export const RESERVED_SHORTCUTS = new Set(["alt+s"]);
export const SHORTCUT_MODIFIERS = new Set(["ctrl", "alt", "shift"]);
export const SHORTCUT_NAMED_KEYS = new Set([
  "escape", "esc", "enter", "return", "tab", "space", "backspace", "delete", "insert", "clear",
  "home", "end", "pageup", "pagedown", "up", "down", "left", "right",
]);
export const SHORTCUT_SYMBOL_KEYS = new Set([
  "`", "-", "=", "[", "]", "\\", ";", "'", ",", ".", "/",
  "!", "@", "#", "$", "%", "^", "&", "*", "(", ")", "_", "|", "~", "{", "}", ":", "<", ">", "?",
]);

export const PROMPT_HISTORY_TRACKED = Symbol.for("powerlinePromptHistoryTracked");
export const PROMPT_HISTORY_STATE_KEY = Symbol.for("powerlinePromptHistoryState");

// ═══════════════════════════════════════════════════════════════════════════
// Path helpers
// ═══════════════════════════════════════════════════════════════════════════

function resolveHome(): string {
  return process.env.HOME || process.env.USERPROFILE || homedir();
}

export function getSettingsPath(): string {
  return join(resolveHome(), ".pi", "agent", "settings.json");
}

export function getStashHistoryPath(): string {
  return join(resolveHome(), ".pi", "agent", "powerline-footer", "stash-history.json");
}

// ═══════════════════════════════════════════════════════════════════════════
// Settings I/O
// ═══════════════════════════════════════════════════════════════════════════

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readSettings(settingsPath: string = getSettingsPath()): Record<string, unknown> {
  try {
    if (!existsSync(settingsPath)) {
      return {};
    }

    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
    if (!isRecord(parsed)) {
      console.debug(`[powerline-footer] Ignoring non-object settings at ${settingsPath}`);
      return {};
    }
    return parsed;
  } catch (error) {
    console.debug(`[powerline-footer] Failed to read settings from ${settingsPath}:`, error);
    return {};
  }
}

export function readSettingsForWrite(
  reason: string,
  settingsPath: string = getSettingsPath(),
): Record<string, unknown> | null {
  if (!existsSync(settingsPath)) {
    return {};
  }

  try {
    const parsed = JSON.parse(readFileSync(settingsPath, "utf-8"));
    if (!isRecord(parsed)) {
      console.debug(`[powerline-footer] Refusing to write ${reason} to non-object settings at ${settingsPath}`);
      return null;
    }
    return parsed;
  } catch (error) {
    console.debug(`[powerline-footer] Failed to parse settings while writing ${reason} at ${settingsPath}:`, error);
    return null;
  }
}

export function persistSettings(
  settings: Record<string, unknown>,
  reason: string,
  settingsPath: string = getSettingsPath(),
): boolean {
  try {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    return true;
  } catch (error) {
    console.debug(`[powerline-footer] Failed to persist ${reason} to ${settingsPath}:`, error);
    return false;
  }
}

export function writeSetting(
  key: string,
  value: unknown,
  reason: string,
  settingsPath: string = getSettingsPath(),
): boolean {
  const settings = readSettingsForWrite(reason, settingsPath);
  if (!settings) {
    return false;
  }

  settings[key] = value;
  return persistSettings(settings, reason, settingsPath);
}

export function writePowerlinePresetSetting(
  preset: StatusLinePreset,
  settingsPath: string = getSettingsPath(),
): boolean {
  return writeSetting("powerline", preset, "preset", settingsPath);
}

// ═══════════════════════════════════════════════════════════════════════════
// Preset validation
// ═══════════════════════════════════════════════════════════════════════════

export function isValidPreset(value: unknown): value is StatusLinePreset {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PRESETS, value);
}

export function normalizePreset(value: unknown): StatusLinePreset | null {
  if (typeof value !== "string") {
    return null;
  }

  const preset = value.trim().toLowerCase();
  return isValidPreset(preset) ? preset : null;
}

export function getStartupWelcomeMode(settings: Record<string, unknown>): "overlay" | "off" {
  return settings.quietStartup === true ? "off" : "overlay";
}

export function getIconMode(settings: Record<string, unknown>): "auto" | "on" | "off" {
  if (settings.powerlineIcons === false || settings.powerlineIcons === "off") {
    return "off";
  }
  if (settings.powerlineIcons === true || settings.powerlineIcons === "on") {
    return "on";
  }
  return "auto";
}

// ═══════════════════════════════════════════════════════════════════════════
// Dev-tree name (settings-driven: the layout is the user's, never the code's)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * settings.json key holding the `dev_tree` segment's settings. Unset means the
 * segment never renders, so the default assumes nothing about how anyone names
 * directories and no particular workspace layout is written into source.
 */
export const DEV_ROOT_KEY = "powerlineDevRoot";

/** A tree label longer than this is a mistaken setting, not a name. */
export const DEV_TREE_NAME_MAX_LENGTH = 40;

/** Defaults for a configured root: label by the tree, not by the folder. */
export const DEFAULT_DEV_ROOT_NAME: DevTreeNameMode = "tree";

/**
 * Read `powerlineDevRoot` into something the segment can act on, or null when
 * the key is absent or of a shape nobody meant — the segment then stays hidden.
 * A bare string is accepted because "point at a folder" is most of what the key
 * does: `{ "powerlineDevRoot": "trees" }`.
 */
export function resolveDevRootSettings(raw: unknown): DevRootSettings | null {
  const value = typeof raw === "string" ? { root: raw } : raw;
  if (!isRecord(value)) return null;

  // A root is a path fragment, so slashes are components and both ends may be
  // padded by hand: "  work/trees/ " names the same folder as "work/trees".
  const components =
    typeof value.root === "string"
      ? value.root.split("/").map((part) => part.trim()).filter(Boolean)
      : [];
  if (components.length === 0) return null;

  return {
    components,
    name: value.name === "basename" ? "basename" : DEFAULT_DEV_ROOT_NAME,
  };
}

/**
 * Which dev tree a directory belongs to, or null when it belongs to none.
 *
 * `root.components` names the folder the trees live in — `["trees"]` for
 * ~/work/trees/<name>, `["work", "trees"]` when there is a wrapper folder above.
 * It has to be a run of consecutive components, and at or above cwd: a root
 * *below* the current directory says nothing about which tree it is in.
 *
 * `name: "tree"` (the default) labels by the component the root contains, which
 * is the checkout you are stood in or under. `name: "basename"` labels by the
 * folder cwd is in, which answers "which checkout" rather than "which tree".
 */
export function devTreeName(pwd: string, root: DevRootSettings | null): string | null {
  if (!pwd.startsWith("/") || !root) return null;

  const parts = pwd.split("/").filter(Boolean);
  const at = indexOfComponents(parts, root.components);
  if (at < 0) return null;

  if (root.name === "basename") {
    // The folder cwd is in — except when cwd *is* the root, where the last
    // component is part of the root and says nothing about the checkout.
    const base = parts.at(-1);
    const isInsideRoot = parts.length > at + root.components.length;
    return base && isInsideRoot ? truncateWithEllipsisByWidth(base, DEV_TREE_NAME_MAX_LENGTH) : null;
  }

  const tree = parts[at + root.components.length];
  return tree ? truncateWithEllipsisByWidth(tree, DEV_TREE_NAME_MAX_LENGTH) : null;
}

/** Where `needle` first appears as a consecutive run of `haystack`, or -1. */
function indexOfComponents(haystack: string[], needle: string[]): number {
  outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

// ═══════════════════════════════════════════════════════════════════════════
// Text helpers
// ═══════════════════════════════════════════════════════════════════════════

export function hasNonWhitespaceText(text: string): boolean {
  return text.trim().length > 0;
}

export function getCurrentEditorText(ctx: any, editor: any): string {
  return editor?.getExpandedText?.() ?? ctx.ui.getEditorText();
}

export function truncateWithEllipsisByWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth === 1) return "…";

  const targetWidth = maxWidth - 1;
  let truncated = "";
  let truncatedWidth = 0;

  for (const char of text) {
    const charWidth = visibleWidth(char);
    if (truncatedWidth + charWidth > targetWidth) break;
    truncated += char;
    truncatedWidth += charWidth;
  }

  return truncated.trimEnd() + "…";
}

export function buildStashPreview(text: string, maxWidth: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "(empty)";
  return truncateWithEllipsisByWidth(compact, maxWidth);
}

// ═══════════════════════════════════════════════════════════════════════════
// Stash history
// ═══════════════════════════════════════════════════════════════════════════

export function normalizeStashHistoryEntries(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const history: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      continue;
    }

    if (!hasNonWhitespaceText(entry)) {
      continue;
    }

    if (history[history.length - 1] === entry) {
      continue;
    }

    history.push(entry);
    if (history.length >= STASH_HISTORY_LIMIT) {
      break;
    }
  }

  return history;
}

export function readPersistedStashHistory(stashHistoryPath: string = getStashHistoryPath()): string[] {
  try {
    if (!existsSync(stashHistoryPath)) {
      return [];
    }

    const parsed = JSON.parse(readFileSync(stashHistoryPath, "utf-8"));
    if (!isRecord(parsed)) {
      console.debug(`[powerline-footer] Ignoring invalid stash history at ${stashHistoryPath}`);
      return [];
    }

    return normalizeStashHistoryEntries(parsed.history);
  } catch (error) {
    console.debug(`[powerline-footer] Failed to read stash history from ${stashHistoryPath}:`, error);
    return [];
  }
}

export function persistStashHistory(
  history: string[],
  stashHistoryPath: string = getStashHistoryPath(),
): void {
  const payload = {
    version: 1,
    history: history.slice(0, STASH_HISTORY_LIMIT),
  };

  try {
    mkdirSync(dirname(stashHistoryPath), { recursive: true });
    writeFileSync(stashHistoryPath, JSON.stringify(payload, null, 2) + "\n");
  } catch (error) {
    console.debug(`[powerline-footer] Failed to persist stash history to ${stashHistoryPath}:`, error);
  }
}

export function pushStashHistory(history: string[], text: string): boolean {
  if (!hasNonWhitespaceText(text)) return false;
  if (history[0] === text) return false;

  history.unshift(text);
  if (history.length > STASH_HISTORY_LIMIT) {
    history.length = STASH_HISTORY_LIMIT;
  }

  return true;
}

// ═══════════════════════════════════════════════════════════════════════════
// Shortcuts
// ═══════════════════════════════════════════════════════════════════════════

export function normalizeShortcut(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidShortcutKeyPart(keyPart: string): boolean {
  const lowerKeyPart = keyPart.toLowerCase();

  if (/^[a-z0-9]$/i.test(keyPart)) return true;
  if (/^f([1-9]|1[0-2])$/i.test(keyPart)) return true;
  if (SHORTCUT_NAMED_KEYS.has(lowerKeyPart)) return true;

  return SHORTCUT_SYMBOL_KEYS.has(keyPart);
}

export function parseShortcutOverride(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }

  const parts = trimmed.split("+");
  if (parts.some((part) => part.length === 0)) {
    return null;
  }

  const modifierParts = parts.slice(0, -1).map((part) => part.toLowerCase());
  if (new Set(modifierParts).size !== modifierParts.length) {
    return null;
  }

  for (const modifier of modifierParts) {
    if (!SHORTCUT_MODIFIERS.has(modifier)) {
      return null;
    }
  }

  const keyPart = parts[parts.length - 1];
  if (!isValidShortcutKeyPart(keyPart)) {
    return null;
  }

  const normalizedKey = SHORTCUT_SYMBOL_KEYS.has(keyPart) ? keyPart : keyPart.toLowerCase();
  return [...modifierParts, normalizedKey].join("+");
}

export function findShortcutReplacement(key: PowerlineShortcutKey, used: Set<string>): string | null {
  const preferred = DEFAULT_SHORTCUTS[key];
  if (!used.has(normalizeShortcut(preferred))) {
    return preferred;
  }

  for (const shortcutKey of SHORTCUT_KEYS) {
    const candidate = DEFAULT_SHORTCUTS[shortcutKey];
    if (!used.has(normalizeShortcut(candidate))) {
      return candidate;
    }
  }

  return null;
}

export function resolveShortcutConfig(settings: Record<string, unknown>): PowerlineShortcuts {
  const resolved: PowerlineShortcuts = { ...DEFAULT_SHORTCUTS };
  const shortcutSettings = settings.powerlineShortcuts;

  if (isRecord(shortcutSettings)) {
    for (const key of SHORTCUT_KEYS) {
      const override = parseShortcutOverride(shortcutSettings[key]);
      if (override) {
        resolved[key] = override;
      }
    }
  }

  const used = new Set<string>([...RESERVED_SHORTCUTS]);

  for (const key of SHORTCUT_KEYS) {
    const configured = resolved[key];
    const normalizedConfigured = normalizeShortcut(configured);

    if (!used.has(normalizedConfigured)) {
      used.add(normalizedConfigured);
      continue;
    }

    const replacement = findShortcutReplacement(key, used);
    /* v8 ignore next 4 -- defensive branch: with N keys and N distinct
       DEFAULT_SHORTCUTS, findShortcutReplacement always finds a slot during
       resolveShortcutConfig. Covered directly by findShortcutReplacement's
       own unit tests. */
    if (!replacement) {
      console.debug(`[powerline-footer] Shortcut conflict for ${key}: "${configured}" is already in use`);
      continue;
    }

    console.debug(
      `[powerline-footer] Shortcut conflict for ${key}: "${configured}" replaced with "${replacement}"`,
    );

    resolved[key] = replacement;
    used.add(normalizeShortcut(replacement));
  }

  return resolved;
}

// ═══════════════════════════════════════════════════════════════════════════
// Prompt history
// ═══════════════════════════════════════════════════════════════════════════

export function getPromptHistoryState(): { savedPromptHistory: string[] } {
  const globalState = globalThis as any;
  if (!globalState[PROMPT_HISTORY_STATE_KEY]) {
    globalState[PROMPT_HISTORY_STATE_KEY] = { savedPromptHistory: [] };
  }
  return globalState[PROMPT_HISTORY_STATE_KEY];
}

export function readPromptHistory(editor: any): string[] {
  const history = editor?.history;
  if (!Array.isArray(history)) return [];

  const normalized: string[] = [];
  for (const entry of history) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (normalized.length > 0 && normalized[normalized.length - 1] === trimmed) continue;
    normalized.push(trimmed);
    if (normalized.length >= PROMPT_HISTORY_LIMIT) break;
  }

  return normalized;
}

export function snapshotPromptHistory(editor: any): void {
  const history = readPromptHistory(editor);
  if (history.length > 0) {
    getPromptHistoryState().savedPromptHistory = [...history];
  }
}

export function restorePromptHistory(editor: any): void {
  const { savedPromptHistory } = getPromptHistoryState();
  if (!savedPromptHistory.length || typeof editor?.addToHistory !== "function") return;

  for (let i = savedPromptHistory.length - 1; i >= 0; i--) {
    editor.addToHistory(savedPromptHistory[i]);
  }
}

export function trackPromptHistory(editor: any): void {
  if (!editor || typeof editor.addToHistory !== "function") return;
  if (editor[PROMPT_HISTORY_TRACKED]) {
    snapshotPromptHistory(editor);
    return;
  }

  const originalAddToHistory = editor.addToHistory.bind(editor);
  editor.addToHistory = (text: string) => {
    originalAddToHistory(text);
    snapshotPromptHistory(editor);
  };
  editor[PROMPT_HISTORY_TRACKED] = true;
  snapshotPromptHistory(editor);
}

// ═══════════════════════════════════════════════════════════════════════════
// Segment layout
// ═══════════════════════════════════════════════════════════════════════════

export function renderSegmentWithWidth(
  segId: StatusLineSegmentId,
  ctx: SegmentContext,
): { content: string; width: number; visible: boolean } {
  const rendered = renderSegment(segId, ctx);
  if (!rendered.visible || !rendered.content) {
    return { content: "", width: 0, visible: false };
  }
  return { content: rendered.content, width: visibleWidth(rendered.content), visible: true };
}

export function buildContentFromParts(
  parts: string[],
  presetDef: { separator: Parameters<typeof getSeparator>[0] },
): string {
  if (parts.length === 0) return "";
  const separatorDef = getSeparator(presetDef.separator);
  const sepAnsi = getFgAnsiCode("sep");
  const sep = separatorDef.left;
  return " " + parts.join(` ${sepAnsi}${sep}${ansi.reset} `) + ansi.reset + " ";
}

/**
 * Responsive segment layout - fits segments into the top bar, overflows the
 * rest to the secondary row. Both rows pack greedily in the preset's own order:
 * a segment too wide for what is left is skipped, and a later, narrower one
 * still takes the free columns. Stopping the row at the first rejection is what
 * hid the git branch on a 110-column bar with 44 columns still empty — the path
 * segment alone is ~55 wide.
 */
export function computeResponsiveLayout(
  ctx: SegmentContext,
  presetDef: {
    separator: Parameters<typeof getSeparator>[0];
    leftSegments: StatusLineSegmentId[];
    rightSegments: StatusLineSegmentId[];
    secondarySegments?: StatusLineSegmentId[];
  },
  availableWidth: number,
): { topContent: string; secondaryContent: string } {
  const separatorDef = getSeparator(presetDef.separator);
  const sepWidth = visibleWidth(separatorDef.left) + 2; // separator + spaces around it

  // Get all segments: primary first, then secondary
  const primaryIds = [...presetDef.leftSegments, ...presetDef.rightSegments];
  const secondaryIds = presetDef.secondarySegments ?? [];
  const allSegmentIds = [...primaryIds, ...secondaryIds];

  // Render all segments and get their widths
  const renderedSegments: { content: string; width: number }[] = [];
  for (const segId of allSegmentIds) {
    const { content, width, visible } = renderSegmentWithWidth(segId, ctx);
    if (visible) {
      renderedSegments.push({ content, width });
    }
  }

  if (renderedSegments.length === 0) {
    return { topContent: "", secondaryContent: "" };
  }

  // Calculate how many segments fit in the row, counting the separator between
  // neighbours only: leading space (1) + trailing space (1) = 2 chars overhead.
  const baseOverhead = 2;
  const packRow = (
    segments: { content: string; width: number }[],
  ): { placed: string[]; rest: { content: string; width: number }[] } => {
    let usedWidth = baseOverhead;
    const placed: string[] = [];
    const rest: { content: string; width: number }[] = [];
    for (const seg of segments) {
      const neededWidth = seg.width + (placed.length > 0 ? sepWidth : 0);
      if (usedWidth + neededWidth <= availableWidth) {
        placed.push(seg.content);
        usedWidth += neededWidth;
      } else {
        rest.push(seg);
      }
    }
    return { placed, rest };
  };

  const { placed: topSegments, rest: overflowSegments } = packRow(renderedSegments);
  // Same rule on the secondary row, so one wide segment in the overflow list
  // cannot hide the ones behind it there either. A segment too wide for either
  // row is the only one that goes unshown.
  const { placed: secondarySegments } = packRow(overflowSegments);

  return {
    topContent: buildContentFromParts(topSegments, presetDef),
    secondaryContent: buildContentFromParts(secondarySegments, presetDef),
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// Git command detection
// ═══════════════════════════════════════════════════════════════════════════

const GIT_BRANCH_PATTERNS = [
  /\bgit\s+(checkout|switch|branch\s+-[dDmM]|merge|rebase|pull|reset|worktree)/,
  /\bgit\s+stash\s+(pop|apply)/,
];

/**
 * Returns true when a bash command string looks like it might change the
 * current git branch or working-tree state enough to warrant a powerline
 * re-render.
 */
export function mightChangeGitBranch(cmd: string): boolean {
  return GIT_BRANCH_PATTERNS.some((p) => p.test(cmd));
}
