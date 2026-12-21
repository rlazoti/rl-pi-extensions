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
import { SettingsMenu } from "../settings/menu/settings-menu.js";
import type { Renderer } from "../ui/renderer.js";
import { BaseMenuHandler } from "./base-handler.js";

/**
 * Handles the "" (empty) argument — opens the base settings menu.
 */
export class SettingsHandler extends BaseMenuHandler {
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
    const menu = new SettingsMenu({
      config: this.settings.getConfig(),
      settings: this.settings,
      onSettingChange: () => {
        this.engine.initialize();
        this.renderer.resetThrottle();
        this.renderer.update(ctx);
      },
      onWarning: (message) => ctx.ui.notify(message, "warning"),
    });

    return {
      menu,
      onClosed: () => {},
    };
  }
}
