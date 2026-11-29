import {
  copyToClipboard,
  DynamicBorder,
  getSettingsListTheme,
  type ExtensionAPI,
  type ReadonlyFooterDataProvider,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Container, Input, Key, type KeyId, fuzzyFilter, matchesKey, type SelectItem, SelectList, type SettingItem, SettingsList, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

import type { ColorScheme, DevRootSettings, SegmentContext, StatusLinePreset, StatusLineSegmentId } from "./types.js";
import { getPreset, PRESETS } from "./presets.js";
import { getSeparator } from "./separators.js";
import { renderSegment } from "./segments.js";
import { getGitStatus, invalidateGitStatus, invalidateGitBranch } from "./git-status.js";
import { ansi, getFgAnsiCode } from "./colors.js";
import {
  DEFAULT_SHORTCUTS,
  PROMPT_HISTORY_TRACKED,
  RESERVED_SHORTCUTS,
  SHORTCUT_KEYS,
  SHORTCUT_MODIFIERS,
  SHORTCUT_NAMED_KEYS,
  SHORTCUT_SYMBOL_KEYS,
  STASH_HISTORY_LIMIT,
  STASH_PREVIEW_WIDTH,
  DEV_ROOT_KEY,
  buildContentFromParts,
  buildStashPreview,
  resolveDevRootSettings,
  computeResponsiveLayout,
  findShortcutReplacement,
  getCurrentEditorText,
  getIconMode,
  getStartupWelcomeMode,
  getSettingsPath,
  getStashHistoryPath,
  hasNonWhitespaceText,
  isRecord,
  isValidPreset,
  isValidShortcutKeyPart,
  normalizePreset,
  normalizeShortcut,
  normalizeStashHistoryEntries,
  parseShortcutOverride,
  persistSettings,
  persistStashHistory,
  pushStashHistory,
  readPersistedStashHistory,
  readSettings,
  readSettingsForWrite,
  renderSegmentWithWidth,
  resolveShortcutConfig,
  restorePromptHistory,
  snapshotPromptHistory,
  getPromptHistoryState,
  mightChangeGitBranch,
  trackPromptHistory,
  truncateWithEllipsisByWidth,
  writePowerlinePresetSetting,
  writeSetting,
  type PowerlineShortcutKey,
  type PowerlineShortcuts,
} from "./helpers.js";
import { WelcomeComponent, discoverLoadedCounts, getRecentSessions } from "./welcome.js";
import { getDefaultColors } from "./theme.js";
import {
  type ProfileConfig,
  findMatchingProfileIndex,
  getActiveProfileIndex,
  getProfileDisplayName,
  getProfilesCache,
  isThinkingLevel,
  parseModelSpec,
  reloadProfiles,
  saveProfiles,
  setActiveProfileIndex,
} from "./profiles.js";

// ═══════════════════════════════════════════════════════════════════════════
// Extension
// ═══════════════════════════════════════════════════════════════════════════

interface PowerlineConfig {
  preset: StatusLinePreset;
}

type EditorFactory = (tui: any, theme: any, keybindings: any) => any;

let config: PowerlineConfig = {
  preset: "default",
};

/** What the extension needs from the git module, as one object so it can be replaced. */
export interface GitDeps {
  getGitStatus: typeof getGitStatus;
  invalidateGitStatus: () => void;
  invalidateGitBranch: () => void;
}

/**
 * The collaborators the extension wires itself to. Each defaults to the real
 * module, so production calls the factory with `pi` alone; a test passes its
 * own to see which wiring fired.
 */
export interface ExtensionDeps {
  git?: GitDeps;
}

export default function powerlineFooter(pi: ExtensionAPI, deps: ExtensionDeps | null = null) {
  const gitApi: GitDeps = deps?.git ?? { getGitStatus, invalidateGitStatus, invalidateGitBranch };
  const startupSettings = readSettings();
  const resolvedShortcuts = resolveShortcutConfig(startupSettings);

  let enabled = true;
  let sessionStartTime = Date.now();
  let currentCtx: any = null;
  let footerDataRef: ReadonlyFooterDataProvider | null = null;
  let getThinkingLevelFn: (() => string) | null = null;
  let isStreaming = false;
  let tuiRef: any = null; // Store TUI reference for forcing re-renders
  let dismissWelcomeOverlay: (() => void) | null = null; // Callback to dismiss welcome overlay
  let welcomeOverlayShouldDismiss = false; // Track early dismissal request (before overlay setup completes)
  let lastUserPrompt = ""; // Last user message for prompt reminder widget
  let showLastPrompt = true; // Cached setting for last prompt visibility
  let devRootSettings: DevRootSettings | null = null; // powerlineDevRoot; null hides dev_tree
  let stashedEditorText: string | null = null;
  let stashedPromptHistory: string[] = readPersistedStashHistory();
  let currentEditor: any = null;
  let powerlineEditorFactory: EditorFactory | null = null;
  let wrappedEditorFactory: EditorFactory | undefined;
  
  // Cache for responsive layout (shared between editor and widget for consistency)
  let lastLayoutWidth = 0;
  let lastLayoutResult: { topContent: string; secondaryContent: string } | null = null;
  let lastLayoutTimestamp = 0;
  let profileSwitchInProgress = false;

  function overlaySelectListTheme(theme: Theme) {
    return {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("warning", text),
    };
  }

  async function showSelectOverlay(
    ctx: any,
    title: string,
    hint: string,
    items: SelectItem[],
    maxVisible: number,
  ): Promise<SelectItem | null> {
    return ctx.ui.custom(
      (tui: any, theme: Theme, _keybindings: any, done: (result: SelectItem | null) => void) => {
        const selectList = new SelectList(items, maxVisible, overlaySelectListTheme(theme));
        const border = (text: string) => theme.fg("dim", text);
        const wrapRow = (text: string, innerWidth: number): string => {
          return `${border("│")}${truncateToWidth(text, innerWidth, "…", true)}${border("│")}`;
        };

        selectList.onSelect = (item) => done(item);
        selectList.onCancel = () => done(null);

        return {
          render: (width: number) => {
            const innerWidth = Math.max(1, width - 2);
            const lines: string[] = [];

            lines.push(border(`╭${"─".repeat(innerWidth)}╮`));
            lines.push(wrapRow(theme.fg("accent", theme.bold(title)), innerWidth));
            lines.push(border(`├${"─".repeat(innerWidth)}┤`));

            for (const line of selectList.render(innerWidth)) {
              lines.push(wrapRow(line, innerWidth));
            }

            lines.push(border(`├${"─".repeat(innerWidth)}┤`));
            lines.push(wrapRow(theme.fg("dim", hint), innerWidth));
            lines.push(border(`╰${"─".repeat(innerWidth)}╯`));

            return lines;
          },
          invalidate: () => selectList.invalidate(),
          handleInput: (data: string) => {
            selectList.handleInput(data);
            tui.requestRender();
          },
        };
      },
      {
        overlay: true,
        overlayOptions: () => ({
          verticalAlign: "center",
          horizontalAlign: "center",
        }),
      },
    );
  }

  function getLiveProfileMatchIndex(ctx: any, profiles: ProfileConfig[]): number | null {
    if (!ctx.model?.provider || !ctx.model?.id) {
      return null;
    }

    return findMatchingProfileIndex(profiles, ctx.model.provider, ctx.model.id, pi.getThinkingLevel());
  }

  function reloadAndSyncActiveProfile(ctx: any): void {
    const profiles = reloadProfiles();
    const activeIndex = getLiveProfileMatchIndex(ctx, profiles);
    setActiveProfileIndex(activeIndex);
  }

  async function runWithProfileSwitchLock(action: () => Promise<void>): Promise<void> {
    if (profileSwitchInProgress) {
      return;
    }

    profileSwitchInProgress = true;
    try {
      await action();
    } finally {
      profileSwitchInProgress = false;
    }
  }

  function requestPowerlineRender(ctx?: any): void {
    if (ctx) {
      currentCtx = ctx;
      getThinkingLevelFn = typeof ctx.getThinkingLevel === "function"
        ? () => ctx.getThinkingLevel()
        : null;
    }

    lastLayoutResult = null;
    lastLayoutWidth = 0;
    lastLayoutTimestamp = 0;
    tuiRef?.requestRender();
  }

  // Track session start
  pi.on("session_start", async (_event, ctx) => {
    sessionStartTime = Date.now();
    currentCtx = ctx;
    lastUserPrompt = "";
    isStreaming = false;

    const settings = readSettings();
    showLastPrompt = settings.showLastPrompt !== false;
    config.preset = normalizePreset(settings.powerline) ?? "default";
    devRootSettings = resolveDevRootSettings(settings[DEV_ROOT_KEY]);
    stashedPromptHistory = readPersistedStashHistory();

    getThinkingLevelFn = () => pi.getThinkingLevel();

    if (enabled && ctx.hasUI && settings.quietStartup !== true) {
      setupWelcomeOverlay(ctx);
    }

    reloadAndSyncActiveProfile(ctx);
  });

  // Pi fires resources_discover after all session_start handlers on startup,
  // reload, new, resume, and fork. Wrap whichever editor those handlers installed.
  pi.on("resources_discover", async (_event, ctx) => {
    if (enabled && ctx.hasUI) {
      await setupCustomEditor(ctx);
    }
  });

  // Invalidate git status on file changes, trigger re-render on potential branch changes
  pi.on("tool_result", async (event) => {
    if (event.toolName === "write" || event.toolName === "edit") {
      gitApi.invalidateGitStatus();
    }
    // Check for bash commands that might change git branch
    if (event.toolName === "bash" && event.input?.command) {
      const cmd = String(event.input.command);
      if (mightChangeGitBranch(cmd)) {
        // Invalidate caches since working tree state changes with branch
        gitApi.invalidateGitStatus();
        gitApi.invalidateGitBranch();
        // Small delay to let git update, then re-render
        setTimeout(() => tuiRef?.requestRender(), 100);
      }
    }
  });

  // Also catch user escape commands (! prefix)
  // Note: This fires BEFORE execution, so we use a longer delay and multiple re-renders
  // to ensure we catch the update after the command completes.
  pi.on("user_bash", async (event) => {
    if (mightChangeGitBranch(event.command)) {
      // Invalidate immediately so next render fetches fresh data
      gitApi.invalidateGitStatus();
      gitApi.invalidateGitBranch();
      // Multiple staggered re-renders to catch fast and slow commands
      setTimeout(() => tuiRef?.requestRender(), 100);
      setTimeout(() => tuiRef?.requestRender(), 300);
      setTimeout(() => tuiRef?.requestRender(), 500);
    }
  });

  // Remember the prompt for the footer's last-prompt echo. Since Pi 1.4 this
  // event is a union: only the `user` arm carries `prompt`, and a run started
  // by an idle custom message has none — assigning it unconditionally wrote
  // `undefined` over the echo and the widget went blank for the rest of the
  // session. A custom run therefore leaves the previous prompt standing.
  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") lastUserPrompt = event.prompt;
  });

  // Track streaming state (footer only shows status during streaming)
  // Also dismiss welcome when agent starts responding (handles `p "command"` case)
  pi.on("agent_start", async (_event, ctx) => {
    isStreaming = true;
    dismissWelcome(ctx);
  });

  // Also dismiss on tool calls (the agent is working now)
  pi.on("tool_call", async (_event, ctx) => {
    dismissWelcome(ctx);
  });

  // Helper to dismiss welcome overlay/header
  function dismissWelcome(_ctx: any) {
    if (dismissWelcomeOverlay) {
      dismissWelcomeOverlay();
      dismissWelcomeOverlay = null;
    } else {
      // Overlay not set up yet (100ms delay) - mark for immediate dismissal when it does
      welcomeOverlayShouldDismiss = true;
    }
  }

  function addStashHistoryEntry(text: string): void {
    const changed = pushStashHistory(stashedPromptHistory, text);
    if (!changed) {
      return;
    }

    persistStashHistory(stashedPromptHistory);
  }

  function copyTextToClipboard(ctx: any, text: string, successMessage?: string): void {
    copyToClipboard(text);
    if (successMessage) {
      ctx.ui.notify(successMessage, "info");
    }
  }

  function getEditorTextForClipboard(ctx: any): string | null {
    const text = getCurrentEditorText(ctx, currentEditor);
    if (hasNonWhitespaceText(text)) {
      return text;
    }

    ctx.ui.notify("Editor is empty", "info");
    return null;
  }

  async function selectStashedPromptFromHistory(ctx: any): Promise<string | null> {
    const historyItems = [...stashedPromptHistory];
    const items: SelectItem[] = historyItems.map((entry, index) => ({
      value: String(index),
      label: `#${index + 1} ${buildStashPreview(entry, STASH_PREVIEW_WIDTH)}`,
    }));

    const selected = await showSelectOverlay(
      ctx, "Stash history", "↑↓ navigate • enter insert • esc cancel",
      items, Math.min(items.length, 10));
    if (!selected) return null;

    const i = Number.parseInt(selected.value, 10);
    return historyItems[i] ?? null;
  }

  async function insertSelectedStash(ctx: any, selected: string): Promise<void> {
    const currentText = getCurrentEditorText(ctx, currentEditor);
    if (!hasNonWhitespaceText(currentText)) {
      ctx.ui.setEditorText(selected);
      ctx.ui.notify("Inserted stashed prompt", "info");
      return;
    }

    const action = await ctx.ui.select("Insert stashed prompt", ["Replace", "Append", "Cancel"]);

    if (action === "Replace") {
      ctx.ui.setEditorText(selected);
      ctx.ui.notify("Replaced editor with stashed prompt", "info");
      return;
    }

    if (action === "Append") {
      const separator = currentText.endsWith("\n") || selected.startsWith("\n") ? "" : "\n";
      ctx.ui.setEditorText(`${currentText}${separator}${selected}`);
      ctx.ui.notify("Appended stashed prompt", "info");
    }
  }

  async function openStashHistory(ctx: any): Promise<void> {
    if (stashedPromptHistory.length === 0) {
      ctx.ui.notify("No stashed prompt history yet", "info");
      return;
    }

    const selected = await selectStashedPromptFromHistory(ctx);
    if (!selected) return;

    await insertSelectedStash(ctx, selected);
  }

  async function switchToProfile(ctx: any, profiles: ProfileConfig[], index: number): Promise<boolean> {
    const profile = profiles[index];
    if (!profile) {
      return false;
    }

    const modelSpec = parseModelSpec(profile.model);
    if (!modelSpec) {
      return false;
    }

    const model = ctx.modelRegistry.find(modelSpec.provider, modelSpec.modelId);
    if (!model) {
      ctx.ui.notify(`Model not found: ${profile.model}`, "warning");
      return false;
    }

    const switched = await pi.setModel(model);
    if (!switched) {
      ctx.ui.notify(`No API key for model: ${profile.model}`, "warning");
      return false;
    }

    // Pinned Pi 0.62 typings predate `max`; remove this cast after the dependency is upgraded.
    pi.setThinkingLevel(profile.thinking as Parameters<typeof pi.setThinkingLevel>[0]);
    setActiveProfileIndex(index);
    requestPowerlineRender(ctx);

    const effectiveThinking = pi.getThinkingLevel();
    const displayName = getProfileDisplayName(profile, model.name);
    ctx.ui.notify(`Switched to: ${displayName} [${effectiveThinking}]`, "info");
    return true;
  }

  function getProfileLabel(ctx: any, profile: ProfileConfig): string {
    const modelSpec = parseModelSpec(profile.model);
    const model = modelSpec ? ctx.modelRegistry.find(modelSpec.provider, modelSpec.modelId) : undefined;
    return getProfileDisplayName(profile, model?.name);
  }

  async function selectProfileFromList(ctx: any, profiles: ProfileConfig[]): Promise<number | null> {
    const activeIndex = getLiveProfileMatchIndex(ctx, profiles);
    const items: SelectItem[] = profiles.map((profile, index) => {
      const num = `#${index + 1}`;
      const name = getProfileLabel(ctx, profile);
      const active = index === activeIndex ? " ✓" : "";
      return {
        value: String(index),
        label: `${num}  ${name}${active}`,
        description: `${profile.model}  [${profile.thinking}]`,
      };
    });

    const selected = await showSelectOverlay(
      ctx, "Model profiles", "↑↓ navigate • enter switch • esc close",
      items, Math.min(items.length, 12));
    if (!selected) return null;

    const i = Number.parseInt(selected.value, 10);
    return Number.isFinite(i) ? i : null;
  }

  async function pickModelFromRegistry(ctx: any): Promise<{ provider: string; id: string; name: string } | null> {
    const available = ctx.modelRegistry.getAvailable();
    if (available.length === 0) {
      ctx.ui.notify("No models available", "warning");
      return null;
    }

    interface ModelEntry { provider: string; id: string; name: string; key: string }
    const allEntries: ModelEntry[] = available.map((m: any) => ({
      provider: m.provider,
      id: m.id,
      name: m.name || m.id,
      key: `${m.provider}/${m.id}`,
    }));

    function entriesToItems(entries: ModelEntry[]): SelectItem[] {
      return entries.map((e) => ({ value: e.key, label: e.name, description: e.provider }));
    }

    return ctx.ui.custom(
      (tui: any, theme: Theme, _keybindings: any, done: (result: ModelEntry | null) => void) => {
        const listTheme = overlaySelectListTheme(theme);
        const border = (text: string) => theme.fg("dim", text);
        const wrapRow = (text: string, innerWidth: number): string => {
          return `${border("│")}${truncateToWidth(text, innerWidth, "…", true)}${border("│")}`;
        };

        const searchInput = new Input();
        let searchValue = "";
        let filteredEntries = allEntries;
        let selectList = new SelectList(entriesToItems(allEntries), Math.min(allEntries.length, 12), listTheme);

        function wireSelectList() {
          selectList.onSelect = (item) => {
            done(filteredEntries.find((e) => e.key === item.value) ?? null);
          };
          selectList.onCancel = () => done(null);
        }
        wireSelectList();

        function applyFilter(query: string) {
          filteredEntries = query
            ? fuzzyFilter(allEntries, query, (e) => `${e.name} ${e.provider} ${e.id}`)
            : allEntries;
          selectList = new SelectList(entriesToItems(filteredEntries), Math.min(filteredEntries.length, 12), listTheme);
          wireSelectList();
        }

        return {
          render: (width: number) => {
            const innerWidth = Math.max(1, width - 2);
            const lines: string[] = [];

            lines.push(border(`╭${"─".repeat(innerWidth)}╮`));
            lines.push(wrapRow(theme.fg("accent", theme.bold("Select model")), innerWidth));
            lines.push(border(`├${"─".repeat(innerWidth)}┤`));

            const searchLine = ` ${theme.fg("muted", "/")} ${searchValue}`;
            lines.push(wrapRow(searchLine, innerWidth));
            lines.push(border(`├${"─".repeat(innerWidth)}┤`));

            for (const line of selectList.render(innerWidth)) {
              lines.push(wrapRow(line, innerWidth));
            }

            lines.push(border(`├${"─".repeat(innerWidth)}┤`));
            lines.push(wrapRow(theme.fg("dim", "type to filter • enter select • esc cancel"), innerWidth));
            lines.push(border(`╰${"─".repeat(innerWidth)}╯`));

            return lines;
          },
          invalidate: () => selectList.invalidate(),
          handleInput: (data: string) => {
            const before = selectList.getSelectedItem();
            selectList.handleInput(data);
            const after = selectList.getSelectedItem();

            // If selectList didn't consume the key, route to search input
            if (before === after) {
              searchInput.handleInput(data);
              const nextValue = searchInput.getValue();
              if (nextValue !== searchValue) {
                searchValue = nextValue;
                applyFilter(searchValue);
              }
            }

            tui.requestRender();
          },
        };
      },
      {
        overlay: true,
        overlayOptions: () => ({
          verticalAlign: "center",
          horizontalAlign: "center",
        }),
      },
    );
  }

  async function pickThinkingLevel(ctx: any): Promise<ProfileConfig["thinking"] | null> {
    const levels: ProfileConfig["thinking"][] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const items: SelectItem[] = levels.map((level) => ({ value: level, label: level }));

    const selected = await showSelectOverlay(
      ctx, "Select thinking level", "↑↓ navigate • enter select • esc cancel",
      items, items.length);
    return selected ? selected.value as ProfileConfig["thinking"] : null;
  }

  async function pickLabel(ctx: any): Promise<string | undefined> {
    return ctx.ui.input("Profile label (optional)", "e.g. Opus Deep");
  }

  async function interactiveAddProfile(ctx: any): Promise<void> {
    const model = await pickModelFromRegistry(ctx);
    if (!model) return;

    const thinking = await pickThinkingLevel(ctx);
    if (!thinking) return;

    const label = await pickLabel(ctx);

    const modelSpec = `${model.provider}/${model.id}`;
    const profiles = reloadProfiles();
    const profile: ProfileConfig = { model: modelSpec, thinking, ...(label ? { label } : {}) };
    const nextProfiles = [...profiles, profile];

    const saved = saveProfiles(nextProfiles);
    if (!saved) {
      ctx.ui.notify("Failed to save profile", "warning");
      return;
    }

    const displayName = label || model.name;
    ctx.ui.notify(`Added profile #${nextProfiles.length}: ${displayName} [${thinking}]`, "info");
  }

  async function openProfileList(ctx: any, profiles: ProfileConfig[]): Promise<void> {
    if (profiles.length === 0) {
      ctx.ui.notify("No profiles configured. Use /model-switcher add to create one.", "info");
      return;
    }

    const selectedIndex = await selectProfileFromList(ctx, profiles);
    if (selectedIndex === null) return;

    await runWithProfileSwitchLock(async () => {
      await switchToProfile(ctx, profiles, selectedIndex);
    });
  }

  async function openPowerlineConfig(ctx: any): Promise<void> {
    const settings = readSettings();
    const items: SettingItem[] = [
      {
        id: "preset",
        label: "Preset",
        description: "Choose which segments and density the bar uses",
        currentValue: config.preset,
        values: ["default", "minimal", "compact", "full", "nerd", "ascii"],
      },
      {
        id: "last-prompt",
        label: "Echo last prompt",
        description: "Show your most recent prompt below the editor",
        currentValue: showLastPrompt ? "show" : "hide",
        values: ["show", "hide"],
      },
      {
        id: "startup-welcome",
        label: "Startup welcome",
        description: "Show the splash overlay on startup or disable it",
        currentValue: getStartupWelcomeMode(settings),
        values: ["overlay", "off"],
      },
      {
        id: "icons",
        label: "Icons",
        description: "Auto-detect icons, force them on, or disable them",
        currentValue: getIconMode(settings),
        values: ["auto", "on", "off"],
      },
    ];

    await ctx.ui.custom((tui: any, theme: Theme, _kb: any, done: () => void) => {
      const container = new Container();
      container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
      container.addChild(new Text(theme.fg("accent", theme.bold("Powerline settings")), 1, 0));

      const settingsList = new SettingsList(
        items,
        Math.min(items.length + 2, 10),
        getSettingsListTheme(),
        (id, newValue) => {
          switch (id) {
            case "preset": {
              const preset = normalizePreset(newValue);
              if (!preset) {
                return;
              }
              config.preset = preset;
              writePowerlinePresetSetting(preset);
              requestPowerlineRender(ctx);
              break;
            }
            case "last-prompt": {
              showLastPrompt = newValue === "show";
              writeSetting("showLastPrompt", showLastPrompt, "showLastPrompt");
              requestPowerlineRender(ctx);
              break;
            }
            case "startup-welcome": {
              const quietStartup = newValue === "off";
              writeSetting("quietStartup", quietStartup, "quietStartup");
              break;
            }
            case "icons": {
              const nextValue = newValue === "auto"
                ? "auto"
                : newValue === "off"
                  ? false
                  : true;
              writeSetting("powerlineIcons", nextValue, "powerlineIcons");
              requestPowerlineRender(ctx);
              break;
            }
          }
        },
        () => done(),
        { enableSearch: true },
      );

      function cycleSelectedSetting(direction: -1 | 1): boolean {
        const state = settingsList as any;
        const displayItems = state.searchEnabled ? state.filteredItems : state.items;
        const selectedItem = displayItems?.[state.selectedIndex] as SettingItem | undefined;
        if (!selectedItem?.values?.length) {
          return false;
        }

        const currentIndex = selectedItem.values.indexOf(selectedItem.currentValue);
        const nextIndex = currentIndex === -1
          ? 0
          : (currentIndex + direction + selectedItem.values.length) % selectedItem.values.length;
        const nextValue = selectedItem.values[nextIndex]!;

        settingsList.updateValue(selectedItem.id, nextValue);
        state.onChange?.(selectedItem.id, nextValue);
        return true;
      }

      container.addChild(settingsList);
      container.addChild(new Text(theme.fg("dim", "←/→ change - ↑/↓ navigate - esc closes - / searches"), 1, 0));
      container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));

      return {
        render(width: number) {
          return container.render(width);
        },
        invalidate() {
          container.invalidate();
        },
        handleInput(data: string) {
          if (matchesKey(data, Key.left)) {
            if (cycleSelectedSetting(-1)) {
              tui.requestRender();
              return;
            }
          }

          if (matchesKey(data, Key.right)) {
            if (cycleSelectedSetting(1)) {
              tui.requestRender();
              return;
            }
          }

          settingsList.handleInput?.(data);
          tui.requestRender();
        },
      };
    });
  }

  pi.on("agent_end", async (_event, ctx) => {
    isStreaming = false;
    if (ctx.hasUI) {
      if (stashedEditorText !== null) {
        if (ctx.ui.getEditorText().trim() === "") {
          ctx.ui.setEditorText(stashedEditorText);
          stashedEditorText = null;
          ctx.ui.setStatus("stash", undefined);
          ctx.ui.notify("Stash restored", "info");
        } else {
          ctx.ui.notify("Stash preserved — clear editor then Alt+S to restore", "info");
        }
      }
    }
  });

  pi.on("session_before_switch", async (_event, ctx) => {
    sessionStartTime = Date.now();
    currentCtx = ctx;
    getThinkingLevelFn = () => pi.getThinkingLevel();
    lastUserPrompt = "";
    isStreaming = false;
    stashedEditorText = null;
    stashedPromptHistory = readPersistedStashHistory();
    if (ctx.hasUI) {
      ctx.ui.setStatus("stash", undefined);
    }
    dismissWelcome(ctx);
    reloadAndSyncActiveProfile(ctx);
  });

  pi.on("model_select", async (_event, ctx) => {
    reloadAndSyncActiveProfile(ctx);

    if (!enabled || !ctx.hasUI) {
      currentCtx = ctx;
      return;
    }

    requestPowerlineRender(ctx);
  });

  async function setPowerlineEnabled(ctx: any, nextEnabled: boolean): Promise<void> {
    if (enabled === nextEnabled) {
      ctx.ui.notify(`Powerline already ${nextEnabled ? "enabled" : "disabled"}`, "info");
      return;
    }

    enabled = nextEnabled;
    if (enabled) {
      await setupCustomEditor(ctx);
      ctx.ui.notify("Powerline enabled", "info");
      return;
    }

    getPromptHistoryState().savedPromptHistory = [];
    stashedEditorText = null;
    setActiveProfileIndex(null);
    ctx.ui.setStatus("stash", undefined);
    if (ctx.ui.getEditorComponent?.() === powerlineEditorFactory) {
      ctx.ui.setEditorComponent(wrappedEditorFactory);
    }
    powerlineEditorFactory = null;
    wrappedEditorFactory = undefined;
    ctx.ui.setFooter(undefined);
    ctx.ui.setHeader(undefined);
    ctx.ui.setWidget("powerline-secondary", undefined);
    ctx.ui.setWidget("powerline-status", undefined);
    ctx.ui.setWidget("powerline-last-prompt", undefined);
    footerDataRef = null;
    tuiRef = null;
    currentEditor = null;
    lastLayoutResult = null;
    ctx.ui.notify("Powerline disabled", "info");
  }

  // Command to configure powerline
  pi.registerCommand("powerline", {
    description: "Open the powerline TUI, change presets, or enable and disable it",
    handler: async (args, ctx) => {
      // Update context reference (command ctx may have more methods)
      currentCtx = ctx;
      const trimmedArgs = args?.trim() ?? "";
      const lowerArgs = trimmedArgs.toLowerCase();

      if (!trimmedArgs) {
        if (!ctx.hasUI) {
          ctx.ui.notify("Powerline config requires the interactive UI", "info");
          return;
        }

        await openPowerlineConfig(ctx);
        return;
      }

      if (lowerArgs === "toggle") {
        await setPowerlineEnabled(ctx, !enabled);
        return;
      }

      if (lowerArgs === "on" || lowerArgs === "enable") {
        await setPowerlineEnabled(ctx, true);
        return;
      }

      if (lowerArgs === "off" || lowerArgs === "disable") {
        await setPowerlineEnabled(ctx, false);
        return;
      }

      const preset = normalizePreset(trimmedArgs);
      if (preset) {
        config.preset = preset;
        lastLayoutResult = null;
        if (enabled) {
          await setupCustomEditor(ctx);
        }

        if (writePowerlinePresetSetting(preset)) {
          ctx.ui.notify(`Preset set to: ${preset}`, "info");
        } else {
          ctx.ui.notify(`Preset set to: ${preset} (not persisted; check settings.json)`, "warning");
        }
        return;
      }

      // Show available presets
      const presetList = Object.keys(PRESETS).join(", ");
      ctx.ui.notify(`Available presets: ${presetList}. Use /powerline for the TUI.`, "info");
    },
  });

  pi.registerCommand("stash-history", {
    description: "Open stashed prompt history picker",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) return;
      if (!enabled) {
        ctx.ui.notify("Powerline is disabled", "info");
        return;
      }

      await openStashHistory(ctx);
    },
  });

  pi.registerShortcut("alt+s", {
    description: "Stash/restore editor text",
    handler: async (ctx) => {
      if (!enabled || !ctx.hasUI) return;

      const rawText = getCurrentEditorText(ctx, currentEditor);
      const hasText = hasNonWhitespaceText(rawText);
      const hasStash = stashedEditorText !== null;

      if (hasText && !hasStash) {
        stashedEditorText = rawText;
        addStashHistoryEntry(rawText);
        ctx.ui.setEditorText("");
        ctx.ui.setStatus("stash", "📋 stash");
        ctx.ui.notify("Text stashed", "info");
        return;
      }

      if (!hasText && hasStash) {
        const restoredText = stashedEditorText;
        if (restoredText === null) {
          ctx.ui.notify("Nothing to stash", "info");
          return;
        }

        ctx.ui.setEditorText(restoredText);
        stashedEditorText = null;
        ctx.ui.setStatus("stash", undefined);
        ctx.ui.notify("Stash restored", "info");
        return;
      }

      if (hasText && stashedEditorText !== null) {
        stashedEditorText = rawText;
        addStashHistoryEntry(rawText);
        ctx.ui.setEditorText("");
        ctx.ui.setStatus("stash", "📋 stash");
        ctx.ui.notify("Stash updated", "info");
        return;
      }

      ctx.ui.notify("Nothing to stash", "info");
    },
  });

  pi.registerShortcut(resolvedShortcuts.stashHistory as KeyId, {
    description: "Open stash history picker",
    handler: async (ctx) => {
      if (!enabled || !ctx.hasUI) return;
      await openStashHistory(ctx);
    },
  });

  pi.registerShortcut(resolvedShortcuts.copyEditor as KeyId, {
    description: "Copy full editor text",
    handler: async (ctx) => {
      if (!enabled || !ctx.hasUI) return;

      const text = getEditorTextForClipboard(ctx);
      if (!text) return;

      copyTextToClipboard(ctx, text, "Copied editor text");
    },
  });

  pi.registerShortcut(resolvedShortcuts.cutEditor as KeyId, {
    description: "Cut full editor text",
    handler: async (ctx) => {
      if (!enabled || !ctx.hasUI) return;

      const text = getEditorTextForClipboard(ctx);
      if (!text) return;

      copyTextToClipboard(ctx, text);
      ctx.ui.setEditorText("");
      ctx.ui.notify("Cut editor text", "info");
    },
  });

  pi.registerShortcut(resolvedShortcuts.profileCycle as KeyId, {
    description: "Cycle to next model profile",
    handler: async (ctx) => {
      if (!enabled || !ctx.hasUI) return;

      await runWithProfileSwitchLock(async () => {
        const profiles = reloadProfiles();
        if (profiles.length === 0) return;

        const currentMatch = getLiveProfileMatchIndex(ctx, profiles);

        const startIndex = currentMatch !== null ? (currentMatch + 1) % profiles.length : 0;
        for (let attempt = 0; attempt < profiles.length; attempt++) {
          const candidateIndex = (startIndex + attempt) % profiles.length;
          const switched = await switchToProfile(ctx, profiles, candidateIndex);
          if (switched) {
            return;
          }
        }

        ctx.ui.notify("No available profiles", "warning");
      });
    },
  });

  pi.registerShortcut(resolvedShortcuts.profileSelect as KeyId, {
    description: "Select and switch model profile",
    handler: async (ctx) => {
      if (!enabled || !ctx.hasUI) return;

      await runWithProfileSwitchLock(async () => {
        const profiles = reloadProfiles();
        if (profiles.length === 0) return;

        const selectedIndex = await selectProfileFromList(ctx, profiles);
        if (selectedIndex === null) return;

        await switchToProfile(ctx, profiles, selectedIndex);
      });
    },
  });

  pi.registerCommand("model-switcher", {
    description: "Manage model profiles. Usage: /model-switcher [add|remove|<number>]",
    handler: async (args, ctx) => {
      const trimmed = args?.trim() ?? "";
      const profiles = reloadProfiles();

      if (!trimmed) {
        await openProfileList(ctx, profiles);
        return;
      }

      const parts = trimmed.split(/\s+/);
      const subcommand = parts[0]?.toLowerCase();

      if (subcommand === "add") {
        // No additional args → interactive picker flow
        if (parts.length === 1) {
          await interactiveAddProfile(ctx);
          return;
        }

        // Text-based: /model-switcher add <model> <thinking> [label...]
        const addMatch = trimmed.match(/^add\s+(\S+)\s+(\S+)([\s\S]*)$/i);
        if (!addMatch) {
          ctx.ui.notify("Usage: /model-switcher add [<model> <thinking> [label...]]", "error");
          return;
        }

        const model = addMatch[1];
        const thinking = addMatch[2].toLowerCase();
        if (!parseModelSpec(model)) {
          ctx.ui.notify("Invalid model format. Use: provider/modelId", "error");
          return;
        }
        if (!isThinkingLevel(thinking)) {
          ctx.ui.notify("Invalid thinking level. Use: off|minimal|low|medium|high|xhigh|max", "error");
          return;
        }

        const label = (addMatch[3] ?? "").trim();
        const nextProfiles: ProfileConfig[] = [...profiles, { model, thinking, ...(label ? { label } : {}) }];
        const saved = saveProfiles(nextProfiles);
        if (!saved) {
          ctx.ui.notify("Failed to save profiles", "warning");
          return;
        }

        ctx.ui.notify(`Added profile #${nextProfiles.length}`, "info");
        return;
      }

      if (subcommand === "remove") {
        if (parts.length !== 2) {
          ctx.ui.notify("Usage: /model-switcher remove <number>", "error");
          return;
        }

        const indexValue = Number.parseInt(parts[1], 10);
        if (!Number.isFinite(indexValue) || indexValue < 1 || indexValue > profiles.length) {
          ctx.ui.notify("Invalid profile number", "error");
          return;
        }

        const removeIndex = indexValue - 1;
        const nextProfiles = profiles.filter((_, index) => index !== removeIndex);
        let nextActiveIndex = getActiveProfileIndex();
        if (nextActiveIndex !== null) {
          if (nextActiveIndex === removeIndex) {
            nextActiveIndex = null;
          } else if (removeIndex < nextActiveIndex) {
            nextActiveIndex -= 1;
          }
          if (nextActiveIndex !== null && nextActiveIndex >= nextProfiles.length) {
            nextActiveIndex = null;
          }
        }

        const saved = saveProfiles(nextProfiles);
        if (!saved) {
          ctx.ui.notify("Failed to save profiles", "warning");
          return;
        }

        setActiveProfileIndex(nextActiveIndex);
        ctx.ui.notify(`Removed profile #${indexValue}`, "info");
        return;
      }

      const indexValue = Number.parseInt(subcommand, 10);
      if (Number.isFinite(indexValue) && parts.length === 1) {
        if (indexValue < 1 || indexValue > profiles.length) {
          ctx.ui.notify("Invalid profile number", "error");
          return;
        }

        await runWithProfileSwitchLock(async () => {
          await switchToProfile(ctx, profiles, indexValue - 1);
        });
        return;
      }

      ctx.ui.notify(
        "Usage: /model-switcher | /model-switcher add | /model-switcher remove <N> | /model-switcher <N>",
        "error",
      );
    },
  });

  function buildSegmentContext(ctx: any, theme: Theme): SegmentContext {
    const presetDef = getPreset(config.preset);
    const colors: ColorScheme = presetDef.colors ?? getDefaultColors();

    // Build usage stats and get thinking level from session
    let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, cost = 0;
    let lastAssistant: AssistantMessage | undefined;
    let thinkingLevelFromSession: string | null = null;
    
    const sessionEvents = ctx.sessionManager?.getBranch?.() ?? [];
    for (const e of sessionEvents) {
      // Check for thinking level change entries
      if (e.type === "thinking_level_change" && e.thinkingLevel) {
        thinkingLevelFromSession = e.thinkingLevel;
      }
      if (e.type === "message" && e.message.role === "assistant") {
        const m = e.message as AssistantMessage;
        if (m.stopReason === "error" || m.stopReason === "aborted") {
          continue;
        }
        input += m.usage.input;
        output += m.usage.output;
        cacheRead += m.usage.cacheRead;
        cacheWrite += m.usage.cacheWrite;
        cost += m.usage.cost.total;
        lastAssistant = m;
      }
    }

    // Calculate context percentage (total tokens used in last turn)
    const contextTokens = lastAssistant
      ? lastAssistant.usage.input + lastAssistant.usage.output +
        lastAssistant.usage.cacheRead + lastAssistant.usage.cacheWrite
      : 0;
    const contextWindow = ctx.model?.contextWindow || 0;
    const contextPercent = contextWindow > 0 ? (contextTokens / contextWindow) * 100 : 0;

    // Get git status (cached)
    const gitBranch = footerDataRef?.getGitBranch() ?? null;
    const gitStatus = gitApi.getGitStatus(gitBranch);

    // Check if using OAuth subscription
    const usingSubscription = ctx.model
      ? ctx.modelRegistry?.isUsingOAuth?.(ctx.model) ?? false
      : false;

    const thinkingLevel = thinkingLevelFromSession ?? getThinkingLevelFn?.() ?? "off";
    const profilesCache = getProfilesCache();
    const activeProfileMatch = ctx.model?.provider && ctx.model?.id
      ? findMatchingProfileIndex(profilesCache, ctx.model.provider, ctx.model.id, thinkingLevel)
      : null;
    const activeProfileLabel = activeProfileMatch !== null
      ? profilesCache[activeProfileMatch]?.label ?? null
      : null;

    return {
      model: ctx.model,
      thinkingLevel,
      activeProfileIndex: activeProfileMatch,
      activeProfileLabel,
      sessionId: ctx.sessionManager?.getSessionId?.(),
      usageStats: { input, output, cacheRead, cacheWrite, cost },
      contextPercent,
      contextWindow,
      autoCompactEnabled: ctx.settingsManager?.getCompactionSettings?.()?.enabled ?? true,
      usingSubscription,
      sessionStartTime,
      git: gitStatus,
      extensionStatuses: footerDataRef?.getExtensionStatuses() ?? new Map(),
      options: presetDef.segmentOptions ?? {},
      devRootSettings,
      theme,
      colors,
    };
  }

  /**
   * Get cached responsive layout or compute fresh one.
   * Layout is cached per render cycle (same width = same layout).
   */
  function getResponsiveLayout(width: number, theme: Theme): { topContent: string; secondaryContent: string } {
    const now = Date.now();
    // Cache is valid if same width and within 50ms (same render cycle)
    if (lastLayoutResult && lastLayoutWidth === width && now - lastLayoutTimestamp < 50) {
      return lastLayoutResult;
    }
    
    const presetDef = getPreset(config.preset);
    const segmentCtx = buildSegmentContext(currentCtx, theme);
    
    lastLayoutWidth = width;
    lastLayoutResult = computeResponsiveLayout(segmentCtx, presetDef, width);
    lastLayoutTimestamp = now;
    
    return lastLayoutResult;
  }

  async function setupCustomEditor(ctx: any): Promise<void> {
    snapshotPromptHistory(currentEditor);

    // Import CustomEditor dynamically and create wrapper
    try {
      const { CustomEditor } = await import("@earendil-works/pi-coding-agent");
      if (!enabled) {
        return;
      }

      let autocompleteFixed = false;
      const existingEditorFactory = ctx.ui.getEditorComponent?.() as EditorFactory | undefined;
      const baseEditorFactory = existingEditorFactory === powerlineEditorFactory
        ? wrappedEditorFactory
        : existingEditorFactory;

      const editorFactory: EditorFactory = (tui: any, editorTheme: any, keybindings: any) => {
        // Create or wrap the active editor, then override render for the status bar.
        // This lets powerline-footer compose with editor-replacement extensions
        // such as vim-mode instead of replacing them with a fresh CustomEditor.
        const editor = baseEditorFactory?.(tui, editorTheme, keybindings)
          ?? new CustomEditor(tui, editorTheme, keybindings);
        currentEditor = editor;
        trackPromptHistory(editor);
        restorePromptHistory(editor);
        
        const originalHandleInput = editor.handleInput.bind(editor);
        editor.handleInput = (data: string) => {
          if (!autocompleteFixed && !(editor as any).autocompleteProvider) {
            autocompleteFixed = true;
            snapshotPromptHistory(editor);
            ctx.ui.setEditorComponent(editorFactory);
            currentEditor?.handleInput(data);
            return;
          }
          // Dismiss welcome overlay/header (use setTimeout to avoid re-entrancy)
          setTimeout(() => dismissWelcome(ctx), 0);
          originalHandleInput(data);
        };
        
        // Store original render
        const originalRender = editor.render.bind(editor);
        
        // Override render: powerline status bar above default editor
        // In shell mode (! prefix), borders turn red
        editor.render = (width: number): string[] => {
          if (width < 10) {
            return originalRender(width);
          }
          
          const lines = originalRender(width);
          if (lines.length === 0 || !currentCtx) return lines;
          
          const result: string[] = [];
          
          // Powerline status bar above editor
          const layout = getResponsiveLayout(width, ctx.ui.theme);
          result.push(layout.topContent);
          
          // Detect shell mode (text starts with ! or !!)
          const editorText = editor.getExpandedText?.() ?? '';
          const isShellMode = editorText.startsWith('!');
          
          if (isShellMode) {
            const red = ansi.getFgAnsi(180, 60, 60);
            for (const line of lines) {
              const stripped = line.replace(/\x1b\[[0-9;]*m/g, '');
              if (/^\s*─{3,}/.test(stripped)) {
                result.push(`${red}${stripped}${ansi.reset}`);
              } else {
                result.push(line);
              }
            }
          } else {
            result.push(...lines);
          }
          
          return result;
        };
        
        return editor;
      };

      if (!enabled) {
        return;
      }

      wrappedEditorFactory = baseEditorFactory;
      powerlineEditorFactory = editorFactory;
      ctx.ui.setEditorComponent(editorFactory);

      // Set up footer data provider access (needed for git branch, extension statuses)
      // Status bar is rendered inside the editor override, footer is empty
      ctx.ui.setFooter((tui: any, _theme: Theme, footerData: ReadonlyFooterDataProvider) => {
        footerDataRef = footerData;
        tuiRef = tui; // Store TUI reference for re-renders on git branch changes
        const unsub = footerData.onBranchChange(() => {
          gitApi.invalidateGitStatus();
          gitApi.invalidateGitBranch();
          tui.requestRender();
        });

        return {
          dispose: unsub,
          invalidate() {},
          render(): string[] {
            return [];
          },
        };
      });

      // Set up secondary row as a widget below editor (above sub bar)
      // Shows overflow segments when top bar is too narrow
      ctx.ui.setWidget("powerline-secondary", (_tui: any, theme: Theme) => {
        return {
          dispose() {},
          invalidate() {},
          render(width: number): string[] {
            if (!currentCtx) return [];
            
            const layout = getResponsiveLayout(width, theme);
            
            if (layout.secondaryContent) {
              return [layout.secondaryContent];
            }
            
            return [];
          },
        };
      }, { placement: "belowEditor" });

      // Set up status notifications widget above editor
      // Shows extension status messages that look like notifications (e.g., "[pi-annotate] Received: CANCEL")
      // Compact statuses (e.g., "MCP: 6 servers") stay in the powerline bar via extension_statuses segment
      ctx.ui.setWidget("powerline-status", () => {
        return {
          dispose() {},
          invalidate() {},
          render(width: number): string[] {
            if (!currentCtx || !footerDataRef) return [];
            
            const statuses = footerDataRef.getExtensionStatuses();
            if (!statuses || statuses.size === 0) return [];
            
            // Collect notification-style statuses (those starting with "[extensionName]")
            const notifications: string[] = [];
            for (const value of statuses.values()) {
              if (value && value.trimStart().startsWith('[')) {
                // Account for leading space when checking width
                const lineContent = ` ${value}`;
                const contentWidth = visibleWidth(lineContent);
                if (contentWidth <= width) {
                  notifications.push(lineContent);
                }
              }
            }
            
            return notifications;
          },
        };
      }, { placement: "aboveEditor" });

      // Last prompt reminder below editor (configurable via showLastPrompt setting)
      ctx.ui.setWidget("powerline-last-prompt", () => {
        return {
          dispose() {},
          invalidate() {},
          render(width: number): string[] {
            if (!showLastPrompt || !lastUserPrompt) return [];
            
            const prefix = `${getFgAnsiCode("sep")}${"↳"}${ansi.reset} `;
            const prefixWidth = 2; // "↳ "
            const availableWidth = width - prefixWidth - 1;
            if (availableWidth < 10) return [];
            
            let promptText = lastUserPrompt.replace(/\s+/g, " ").trim();
            if (!promptText) return [];

            promptText = truncateWithEllipsisByWidth(promptText, availableWidth);

            const styledPrompt = `${getFgAnsiCode("sep")}${promptText}${ansi.reset}`;
            return [` ${prefix}${styledPrompt}`];
          },
        };
      }, { placement: "belowEditor" });
    } catch (error) {
      console.debug("[powerline-footer] Failed to initialize custom editor:", error);
    }
  }

  function setupWelcomeOverlay(ctx: any) {
    const modelName = ctx.model?.name || ctx.model?.id || "No model";
    const providerName = ctx.model?.provider || "Unknown";
    const loadedCounts = discoverLoadedCounts();
    const recentSessions = getRecentSessions(3);
    
    // Small delay to let pi-mono finish initialization
    setTimeout(() => {
      // Skip overlay if:
      // 1. Extension is disabled
      // 2. Dismissal was explicitly requested (agent_start/keypress fired)
      // 3. Agent is already streaming
      // 4. Session already has assistant messages (agent already responded)
      if (!enabled || welcomeOverlayShouldDismiss || isStreaming) {
        welcomeOverlayShouldDismiss = false;
        return;
      }
      
      // Check if session already has activity (handles p "command" case)
      const sessionEvents = ctx.sessionManager?.getBranch?.() ?? [];
      const hasActivity = sessionEvents.some((e: any) => 
        (e.type === "message" && e.message?.role === "assistant") ||
        e.type === "tool_call" ||
        e.type === "tool_result"
      );
      if (hasActivity) {
        return;
      }
      
      ctx.ui.custom(
        (tui: any, _theme: any, _keybindings: any, done: (result: void) => void) => {
          const welcome = new WelcomeComponent(
            modelName,
            providerName,
            recentSessions,
            loadedCounts,
          );
          
          let countdown = 30;
          let dismissed = false;
          
          const dismiss = () => {
            if (dismissed) return;
            dismissed = true;
            clearInterval(interval);
            dismissWelcomeOverlay = null;
            done();
          };
          
          // Store dismiss callback so agent_start/keypress can trigger it
          dismissWelcomeOverlay = dismiss;
          
          // Double-check: dismissal might have been requested between the outer check
          // and this callback running
          if (welcomeOverlayShouldDismiss) {
            welcomeOverlayShouldDismiss = false;
            dismiss();
          }
          
          const interval = setInterval(() => {
            if (dismissed) return;
            countdown--;
            welcome.setCountdown(countdown);
            tui.requestRender();
            if (countdown <= 0) dismiss();
          }, 1000);
          
          return {
            cmuxStatusWait: false,
            focused: false,
            invalidate: () => welcome.invalidate(),
            render: (width: number) => welcome.render(width),
            handleInput: () => dismiss(),
            dispose: () => {
              dismissed = true;
              clearInterval(interval);
            },
          };
        },
        {
          overlay: true,
          overlayOptions: () => ({
            verticalAlign: "center",
            horizontalAlign: "center",
          }),
        },
      ).catch((error: unknown) => {
        console.debug("[powerline-footer] Welcome overlay failed:", error);
      });
    }, 100);
  }
}
