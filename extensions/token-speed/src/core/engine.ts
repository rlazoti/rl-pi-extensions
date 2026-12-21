import type { SettingsProvider, TokenSpeedConfig } from "../config/types.js";
import {
  COUNT_STRATEGY_DEFAULT,
  type CountStrategy,
} from "../settings/items/count-strategy.js";
import {
  END_TPS_BEHAVIOR_DEFAULT,
  type EndTpsBehavior,
} from "../settings/items/end-tps-behavior.js";
import { SLIDING_WINDOW_DEFAULT } from "../settings/items/sliding-window.js";
import { USE_PROVIDER_TOKENS_DEFAULT } from "../settings/items/use-provider-tokens.js";
import { SlidingWindow } from "./sliding-window.js";

const TOKEN_REGEX = /\w+|[^\s\w]/g;

/** The prompt-token fields used by the prefill estimate. */
export interface PromptUsage {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
  output?: number;
}

export class TokenSpeedEngine {
  private _isStreaming = false;
  private _isPaused = false;

  private _tokenCount = 0;
  private _messageTokenCount = 0;
  private _messageOpen = false;
  private _hasIncompleteProviderUsage = false;
  private _startTime = 0;
  private _endTime = 0;

  private _ttftStart = 0;
  private _ttftEnd = 0;

  private _prefillStart = 0;
  private _prefillEnd = 0;
  private _prefillTokens = 0;

  private _startPause = 0;
  private _pausedMs = 0;

  private _tps = 0;
  private _countedUsageOutput = 0;
  private _providerTokensActive = false;

  private _slidingWindow: SlidingWindow;
  private _useProviderTokens = USE_PROVIDER_TOKENS_DEFAULT;
  private _countStrategy: CountStrategy = COUNT_STRATEGY_DEFAULT;
  private _endTpsBehavior: EndTpsBehavior = END_TPS_BEHAVIOR_DEFAULT;
  private _providerId: string | undefined;

  private readonly settings: SettingsProvider;
  constructor(settings: SettingsProvider) {
    this.settings = settings;

    this._slidingWindow = new SlidingWindow(SLIDING_WINDOW_DEFAULT);
  }

  /**
   * Loads configuration.
   * Must be called after `settings.initialize()`.
   */
  initialize(): void {
    this._providerId = undefined;
    this._hasIncompleteProviderUsage = false;
    this._prefillStart = 0;
    this._prefillEnd = 0;
    this._prefillTokens = 0;
    this.applyConfig(this.settings.getConfig());
  }

  /**
   * Re-applies provider-dependent configuration for the given provider.
   *
   * Resolves the effective config (base + provider override block) and
   * refreshes the engine-side fields (slidingWindow, useProviderTokens,
   * countStrategy, endTpsBehavior). A no-op when the provider is unchanged
   * or when a stream is active — mid-stream switches are picked up at the
   * next stream start instead, so the sliding window is never reset while
   * a stream is in flight.
   *
   * @param providerId The pi ProviderId (e.g. "anthropic"), or undefined
   *   when no model is active (base config applies).
   */
  applyProvider(providerId?: string): void {
    if (providerId === this._providerId || this._isStreaming) return;
    this._providerId = providerId;
    this.applyConfig(this.settings.resolveConfig(providerId));
  }

  /**
   * Applies engine-side fields from a resolved config (fresh sliding
   * window, counting strategy, provider-token usage, end-of-stream
   * behavior). Shared by `initialize` and `applyProvider`.
   */
  private applyConfig(config: TokenSpeedConfig): void {
    this._slidingWindow = new SlidingWindow(config.slidingWindow);
    this._countStrategy = config.countStrategy;
    this._useProviderTokens = config.useProviderTokens;
    this._endTpsBehavior = config.endTpsBehavior;
  }

  /**
   * Records a streaming delta.
   *
   * Uses provider-reported output-token count when available.
   * Otherwise, falls back to this extension's counter.
   *
   * Counting behavior:
   * - `direct`: Counts 1 token per delta (text, thinking, toolcall)
   * - `estimate`: Approximates tokens from delta text using word-boundary regex
   *
   * @param delta The delta string (text, thinking, or tool-call).
   * @param usageOutput Provider-reported cumulative output-token count (optional).
   * @param usage Provider prompt usage, when supplied with the delta (optional).
   */
  recordDelta(
    delta: string,
    usageOutput?: number,
    usage?: PromptUsage,
  ): void {
    if (!this._isStreaming) return;
    if (this._isPaused) this.resume();
    if (usage !== undefined) this.stopPrefill(usage);

    if (
      this._useProviderTokens &&
      usageOutput !== undefined &&
      Number.isFinite(usageOutput) &&
      usageOutput >= 0 &&
      usageOutput > this._countedUsageOutput
    ) {
      const firstProviderReport = !this._providerTokensActive;
      const providerDelta = firstProviderReport
        ? usageOutput
        : usageOutput - this._countedUsageOutput;

      if (firstProviderReport) {
        // Replace this response's fallback estimate with the authoritative
        // provider count. The correction is retroactive knowledge, not a
        // new burst of decoding: it updates the total only. Recording it
        // into the window (or resetting it here) would show a long response
        // as thousands of tok/s over the window floor.
        this._tokenCount = Math.max(
          0,
          this._tokenCount + usageOutput - this._messageTokenCount,
        );
        this._messageTokenCount = usageOutput;
        this._providerTokensActive = true;
        this._countedUsageOutput = usageOutput;
      } else {
        this._tokenCount += providerDelta;
        this._messageTokenCount += providerDelta;
        this._countedUsageOutput = usageOutput;
        this.recordWindow(providerDelta);
      }
      return;
    }

    // A provider count is authoritative once it has been observed. A repeated
    // or missing count must not add another token on top of that count.
    if (this._providerTokensActive) return;

    // Fallback: estimate or direct counting
    const tokens =
      this._countStrategy === "estimate" ? this.estimateTokens(delta) : 1;
    this.recordTokens(tokens);
  }

  /**
   * Starts per-response accounting without resetting the agent-run timer.
   * Provider usage is cumulative per assistant response, not per agent run.
   */
  startMessage(): void {
    this._messageOpen = true;
    this._messageTokenCount = 0;
    this._countedUsageOutput = 0;
    this._providerTokensActive = false;
    this._slidingWindow.reset();
    this._tps = 0;
  }

  /**
   * Reconciles the current response and excludes the gap before the next one.
   */
  finishMessage(outputTokens?: number): void {
    if (outputTokens !== undefined) this.reconcileMessage(outputTokens);
    this._messageOpen = false;
    this.pause();
  }

  private reconcileMessage(outputTokens: number): void {
    const hasLowerProviderCount =
      this._providerTokensActive && outputTokens < this._messageTokenCount;
    if (
      !this._messageOpen ||
      !Number.isFinite(outputTokens) ||
      outputTokens < 0 ||
      (outputTokens === 0 && this._messageTokenCount > 0) ||
      hasLowerProviderCount
    ) {
      // Some providers leave usage at zero or omit fields in the final
      // report. Keep the live count instead of erasing real deltas.
      if (hasLowerProviderCount) this._hasIncompleteProviderUsage = true;
      return;
    }
    this._tokenCount = Math.max(
      0,
      this._tokenCount + outputTokens - this._messageTokenCount,
    );
    this._messageTokenCount = outputTokens;
    this._messageOpen = false;
    this._countedUsageOutput = outputTokens;
    this._providerTokensActive = false;
  }

  /**
   * Snap the total to the authoritative usage so the final average is exact.
   *
   * @param tokens The authoritative token count from the agent end event.
   */
  reconcileTotal(tokens: number): void {
    if (tokens > 0 && !this._hasIncompleteProviderUsage) {
      this._tokenCount = tokens;
      this._messageTokenCount = 0;
      this._messageOpen = false;
      this._providerTokensActive = false;
    }
  }

  /**
   * Whether a streaming session is currently active
   */
  get isStreaming() {
    return this._isStreaming;
  }

  /**
   * Total number of tokens recorded since stream start
   */
  get tokenCount() {
    return this._tokenCount;
  }

  /**
   * Returns elapsed milliseconds since stream start (0 if not started)
   */
  get elapsedMs(): number {
    if (this._startTime === 0) return 0;
    const now = this.now();
    const end = this.isStreaming ? now : this._endTime;
    const activePause = this._isPaused
      ? Math.max(0, now - this._startPause)
      : 0;
    return Math.max(
      0,
      end - this._startTime - this._pausedMs - activePause,
    );
  }

  /** Returns elapsed seconds since stream start (0 if not started). */
  get elapsedSeconds(): number {
    return this.elapsedMs / 1000;
  }

  /**
   * Returns the current time in milliseconds. Overridable for testing.
   */
  protected now(): number {
    return Date.now();
  }

  /**
   * Returns tokens-per-second based on a time-based sliding window while streaming.
   * When streaming has finished, behavior depends on `endTpsBehavior`:
   * - `"average"` (default): returns the overall average TPS for consistency with stats.
   * - `"last"`: returns the last sliding window measurement.
   */
  get tps(): number {
    if (this._isStreaming) return this._tps;
    if (this._endTpsBehavior === "last") return this._tps;
    return this.tpsAvg;
  }

  /**
   * Returns the overall average tokens-per-second for the entire stream.
   * Computed as total tokens / elapsed seconds. Returns 0 if no time has elapsed.
   */
  get tpsAvg(): number {
    if (this.elapsedSeconds <= 0) return 0;
    return this._tokenCount / this.elapsedSeconds;
  }

  /**
   * Returns time to first token in milliseconds
   */
  get ttft(): number {
    return Math.max(this._ttftEnd - this._ttftStart, 0);
  }

  /** Request-to-first-content time in milliseconds, when available. */
  get prefillMs(): number {
    if (this._prefillStart === 0 || this._prefillEnd === 0) return 0;
    return Math.max(this._prefillEnd - this._prefillStart, 0);
  }

  /** Prompt tokens used by the latest prefill estimate. */
  get prefillTokens(): number {
    return this._prefillTokens;
  }

  /** Estimated prompt tokens per second, or 0 when unavailable. */
  get prefillTps(): number {
    if (this.prefillMs <= 0 || this._prefillTokens <= 0) return 0;
    return this._prefillTokens / (this.prefillMs / 1000);
  }

  /**
   * Starts a new streaming session.
   */
  start(): void {
    if (this._isStreaming) return;

    this._tokenCount = 0;
    this._messageTokenCount = 0;
    this._messageOpen = true;
    this._hasIncompleteProviderUsage = false;
    this._isPaused = false;
    this._startPause = 0;
    this._isStreaming = true;
    this._startTime = this.now();
    this._endTime = this.now();
    this._slidingWindow.reset();
    this._countedUsageOutput = 0;
    this._providerTokensActive = false;
    this._tps = 0;
    this._pausedMs = 0;
    // Note: TTFT fields are deliberately NOT reset here — nor in stop().
    // `startTTFT()` fires on user `message_start` *before* the first
    // `text_start` calls start(), so any reset here would wipe the just-
    // armed measurement. Continuations without a user message correctly
    // keep the turn's first-response TTFT.
  }

  /**
   * Records the start timestamp for TTFT measurement.
   */
  startTTFT(): void {
    this._ttftStart = this.now();
    this._ttftEnd = 0;
  }

  /**
   * Records the end timestamp for TTFT measurement.
   * Only captures once per stream (guarded by _ttftEnd), and only when a
   * measurement was actually started — streams with no user `message_start`
   * (queued follow-up continuations) never call `startTTFT()`, so `_ttftStart`
   * stays 0 and stopping would otherwise report an epoch-sized TTFT.
   */
  stopTTFT(): void {
    if (this._ttftStart === 0 || this._ttftEnd !== 0) return;
    this._ttftEnd = this.now();
  }

  /** Starts timing a provider request for the prefill estimate. */
  startPrefill(): void {
    this._prefillStart = this.now();
    this._prefillEnd = 0;
    this._prefillTokens = 0;
  }

  /**
   * Stops the request timer at the first content event and records any prompt
   * usage supplied with that event.
   */
  stopPrefill(usage?: PromptUsage): void {
    if (this._prefillStart !== 0 && this._prefillEnd === 0) {
      this._prefillEnd = this.now();
    }
    this.updatePrefillUsage(usage);
  }

  /** Reconciles prefill usage when the final assistant message arrives. */
  reconcilePrefill(usage?: PromptUsage): void {
    this.updatePrefillUsage(usage);
  }

  private updatePrefillUsage(usage?: PromptUsage): void {
    if (!usage) return;
    let tokens = 0;
    for (const value of [usage.input, usage.cacheRead, usage.cacheWrite]) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
        tokens += value;
      }
    }
    // Pi normalizes input as uncached tokens; cache fields are separate.
    // Keep the largest complete count when a later report omits a field.
    if (tokens > 0) {
      this._prefillTokens = Math.max(this._prefillTokens, tokens);
    }
  }

  /**
   * Stops streaming.
   */
  stop(): void {
    if (!this._isStreaming) return;
    this._isStreaming = false;
    this._endTime = this.now();
    if (this._isPaused) {
      this._pausedMs += Math.max(0, this._endTime - this._startPause);
      this._isPaused = false;
      this._startPause = 0;
    }
    this._slidingWindow.reset();
  }

  /**
   * Pauses the timer. Call before a tool call ends to exclude its execution time.
   * The next `recordDelta` will call `resume()`.
   */
  pause(): void {
    if (!this._isStreaming || this._isPaused) return;
    this._isPaused = true;
    this._startPause = this.now();
  }

  /**
   * Resumes the timer, updating the paused time.
   */
  private resume(): void {
    if (!this._isPaused) return;
    this._pausedMs += Math.max(0, this.now() - this._startPause);
    this._isPaused = false;
    this._startPause = 0;
  }

  /**
   * Records a batch of tokens, pushing a timestamped event for TPS calculation.
   *
   * @param tokens The number of tokens to record.
   */
  private recordTokens(tokens: number): void {
    if (!this._isStreaming || tokens <= 0) return;

    this._tokenCount += tokens;
    this._messageTokenCount += tokens;
    this.recordWindow(tokens);
  }

  private recordWindow(tokens: number): void {
    const timestamp = this.now();
    if (tokens > 0) this._slidingWindow.record(tokens, timestamp);
    this._tps = this._slidingWindow.getTps(timestamp);
  }

  /**
   * Estimates tokens in a text string using a word-boundary regex.
   * Used as a fallback when the provider doesn't report token counts.
   *
   * @param text The text to estimate token count for.
   * @returns The estimated number of tokens.
   */
  private estimateTokens(text: string): number {
    if (!text) return 0;
    const matches = text.match(TOKEN_REGEX);
    return matches ? matches.length : 0;
  }
}
