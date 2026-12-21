import type {
  ExtensionCommandContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import type {
  KeybindingsManager,
  SettingsList,
  TUI,
} from "@earendil-works/pi-tui";
import type { SettingsProvider } from "../config/types.js";
import type { TokenSpeedEngine } from "../core/engine.js";
import { OverrideSettingsMenu } from "../settings/menu/override-settings-menu.js";
import type { Renderer } from "../ui/renderer.js";
import { BaseMenuHandler } from "./base-handler.js";

/**
 * Handles the "overrides" argument — opens the per-provider overrides menu.
 */
export class OverridesHandler extends BaseMenuHandler {
  private readonly renderer: Renderer;
  private readonly engine: TokenSpeedEngine;
  private readonly settings: SettingsProvider;
  constructor(
    renderer: Renderer,
    engine: TokenSpeedEngine,
    settings: SettingsProvider,
  ) {
    super();
    this.renderer = renderer;
    this.engine = engine;
    this.settings = settings;
  }

  protected override createMenu(ctx: ExtensionCommandContext): {
    menu: {
      create: (
        tui: TUI,
        theme: Theme,
        keybindings: KeybindingsManager,
        done: (value?: string) => void,
      ) => SettingsList;
    };
    onClosed: () => void;
  } {
    const overrides = this.settings.getConfig().providerOverrides;
    const menu = new OverrideSettingsMenu({
      overrides: { ...overrides },
      persist: (next) => this.settings.setProviderOverrides(next),
      settings: this.settings,
      onSettingChange: () => {
        this.engine.initialize();
        this.engine.applyProvider(ctx.model?.provider);
        this.renderer.resetThrottle();
        this.renderer.update(ctx);
      },
      onWarning: (message) => ctx.ui.notify(message, "error"),
    });

    return {
      menu,
      onClosed: () => {},
    };
  }
}
