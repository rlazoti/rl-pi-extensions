import { ScalarSettingsItem } from "./scalar.js";

export type CountStrategy = "estimate" | "direct";

export const COUNT_STRATEGY_DEFAULT: CountStrategy = "estimate";

const COUNT_STRATEGY_LABELS: Record<CountStrategy, string> = {
  estimate: "Estimate (fallback)",
  direct: "Direct (one per delta)",
};

/**
 * Enum setting: how to count tokens during streaming.
 */
export class CountStrategySettingsItem extends ScalarSettingsItem<CountStrategy> {
  constructor() {
    super({
      id: "countStrategy",
      label: "Count strategy",
      description:
        "Fallback counting when provider counts are unavailable: one per delta or an estimate from text",
      default: COUNT_STRATEGY_DEFAULT,
      labels: COUNT_STRATEGY_LABELS,
    });
  }
}
