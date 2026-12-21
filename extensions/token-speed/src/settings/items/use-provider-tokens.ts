import { ScalarSettingsItem } from "./scalar.js";

export const USE_PROVIDER_TOKENS_DEFAULT = true;

/**
 * Boolean toggle: use the provider's token count vs the extension's counter.
 *
 * Uses ScalarSettingsItem with `toggle` for On/Off display labels.
 */
export class UseProviderTokensSettingsItem extends ScalarSettingsItem<boolean> {
  constructor() {
    super({
      id: "useProviderTokens",
      label: "Use provider tokens",
      description:
        "Prefer provider-reported output token counts and use the configured fallback until they are available",
      default: USE_PROVIDER_TOKENS_DEFAULT,
      toggle: ["On", "Off"],
    });
  }
}
