import type { SettingsItem } from "./base.js";
import { COLOR_ITEMS } from "./items/colors/index.js";
import { ColorsGroupSettingsItem } from "./items/colors/group.js";
import { CountStrategySettingsItem } from "./items/count-strategy.js";
import { DisplaySettingsItem } from "./items/display.js";
import { DISPLAY_COLOR_ITEMS } from "./items/display-colors/index.js";
import { DisplayColorsGroupSettingsItem } from "./items/display-colors/group.js";
import { EndTpsBehaviorSettingsItem } from "./items/end-tps-behavior.js";
import { FormatDurationSettingsItem } from "./items/format-duration.js";
import { IconSettingsItem } from "./items/icon.js";
import { SuffixThemeSettingsItem } from "./items/suffix-theme.js";
import { PrefixSettingsItem } from "./items/prefix.js";
import { SlidingWindowSettingsItem } from "./items/sliding-window.js";
import { THRESHOLD_ITEMS } from "./items/thresholds/index.js";
import { ThresholdsGroupSettingsItem } from "./items/thresholds/group.js";
import { UpdateIntervalSettingsItem } from "./items/update-interval.js";
import { UseProviderTokensSettingsItem } from "./items/use-provider-tokens.js";

// ── Settings item definitions ──────────────────────────────────────────
// Instantiated at module load time; consumed by Settings, OverrideValidator,
// and menu construction.
export const SETTINGS_ITEMS: Record<string, SettingsItem> = {
  display: new DisplaySettingsItem(),
  icon: new IconSettingsItem(),
  prefix: new PrefixSettingsItem(),
  updateInterval: new UpdateIntervalSettingsItem(),
  useProviderTokens: new UseProviderTokensSettingsItem(),
  countStrategy: new CountStrategySettingsItem(),
  slidingWindow: new SlidingWindowSettingsItem(),
  endTpsBehavior: new EndTpsBehaviorSettingsItem(),
  formatDuration: new FormatDurationSettingsItem(),
  suffixTheme: new SuffixThemeSettingsItem(),
  thresholds: new ThresholdsGroupSettingsItem(),
  colors: new ColorsGroupSettingsItem(),
  displayColors: new DisplayColorsGroupSettingsItem(),
};

export const TIER_SETTINGS_ITEMS: Record<string, SettingsItem> = {
  ...Object.fromEntries(
    Object.entries(THRESHOLD_ITEMS).map(([k, v]) => [`thresholds.${k}`, v]),
  ),
  ...Object.fromEntries(
    Object.entries(COLOR_ITEMS).map(([k, v]) => [`colors.${k}`, v]),
  ),
};

export const DISPLAY_COLOR_SETTINGS_ITEMS: Record<string, SettingsItem> = {
  ...Object.fromEntries(
    Object.entries(DISPLAY_COLOR_ITEMS).map(([k, v]) => [
      `displayColors.${k}`,
      v,
    ]),
  ),
};
