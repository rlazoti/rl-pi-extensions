import { describe, expect, it } from "./test-support.ts";

import { EventManager } from "../src/core/events.ts";
import { TokenSpeedEngine } from "../src/core/engine.ts";
import { makeSettingsMock } from "./mocks/settings.ts";

class TimeMockedEngine extends TokenSpeedEngine {
  private mockTime: number;

  constructor(
    settings: ReturnType<typeof makeSettingsMock>,
    mockTime: number,
  ) {
    super(settings);
    this.mockTime = mockTime;
  }

  protected override now(): number {
    return this.mockTime;
  }

  tick(ms: number): void {
    this.mockTime += ms;
  }
}

const makeEngine = (
  initial: Parameters<typeof makeSettingsMock>[0] = {},
  time = 1000,
) => {
  const settings = makeSettingsMock(initial);
  const engine = new TimeMockedEngine(settings, time);
  engine.initialize();
  engine.start();
  return engine;
};

describe("token-speed regressions", () => {
  it("excludes tool execution usage from final decode tokens", () => {
    const settings = makeSettingsMock({
      useProviderTokens: false,
      countStrategy: "direct",
    });
    const engine = new TokenSpeedEngine(settings);
    engine.initialize();
    engine.start();
    engine.recordDelta("x");
    const renderer = { resetThrottle() {}, update() {} } as any;
    const events = new EventManager(engine, renderer, settings);

    events.handleAgentEnd(
      {
        messages: [
          { role: "assistant", usage: { output: 40 } },
          { role: "toolResult", usage: { output: 1000 } },
        ],
      } as any,
      {} as any,
    );

    expect(engine.tokenCount).toBe(40);
  });

  it("keeps fallback tokens when another response has authoritative usage", () => {
    const settings = makeSettingsMock({
      useProviderTokens: true,
      countStrategy: "direct",
    });
    const engine = new TimeMockedEngine(settings, 1000);
    engine.initialize();
    engine.start();
    const events = new EventManager(
      engine,
      { resetThrottle() {}, update() {} } as any,
      settings,
    );

    events.handleMessageStart({ message: { role: "assistant" } });
    engine.recordDelta("x");
    events.handleMessageEnd({ message: { role: "assistant" } });
    events.handleMessageStart({ message: { role: "assistant" } });
    engine.recordDelta("y", 10);
    events.handleMessageEnd({
      message: { role: "assistant", usage: { output: 10 } },
    });
    events.handleAgentEnd(
      {
        messages: [
          { role: "assistant" },
          { role: "assistant", usage: { output: 10 } },
        ],
      } as any,
      {} as any,
    );

    expect(engine.tokenCount).toBe(11);
  });

  it("does not erase fallback tokens for a zero usage report", () => {
    const settings = makeSettingsMock({
      useProviderTokens: true,
      countStrategy: "direct",
    });
    const engine = new TimeMockedEngine(settings, 1000);
    engine.initialize();
    engine.start();
    const events = new EventManager(
      engine,
      { resetThrottle() {}, update() {} } as any,
      settings,
    );

    events.handleMessageStart({ message: { role: "assistant" } });
    engine.recordDelta("x");
    events.handleMessageEnd({
      message: { role: "assistant", usage: { output: 0 } },
    });
    events.handleAgentEnd(
      {
        messages: [{ role: "assistant", usage: { output: 0 } }],
      } as any,
      {} as any,
    );

    expect(engine.tokenCount).toBe(1);
  });

  it("keeps a live provider count when the final report is lower", () => {
    const settings = makeSettingsMock({
      useProviderTokens: true,
      countStrategy: "direct",
    });
    const engine = new TimeMockedEngine(settings, 1000);
    engine.initialize();
    engine.start();
    const events = new EventManager(
      engine,
      { resetThrottle() {}, update() {} } as any,
      settings,
    );

    events.handleMessageStart({ message: { role: "assistant" } });
    engine.recordDelta("x", 10);
    events.handleMessageEnd({
      message: { role: "assistant", usage: { output: 5 } },
    });
    events.handleAgentEnd(
      {
        messages: [{ role: "assistant", usage: { output: 5 } }],
      } as any,
      {} as any,
    );

    expect(engine.tokenCount).toBe(10);
  });

  it("does not restart the pause window when pause is repeated", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    engine.recordDelta("x");
    engine.pause();
    engine.tick(5000);
    engine.pause();
    engine.tick(5000);
    engine.stop();

    expect(engine.elapsedMs).toBe(0);
  });

  it("freezes elapsed time while a pause is active", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    engine.recordDelta("x");
    engine.pause();
    engine.tick(5000);

    expect(engine.elapsedMs).toBe(0);
  });

  it("uses a fresh provider sequence for each assistant response", () => {
    const engine = makeEngine({
      useProviderTokens: true,
      countStrategy: "direct",
    });
    engine.startMessage();
    engine.recordDelta("a", 10);
    engine.finishMessage(10);
    engine.startMessage();
    engine.recordDelta("b", 5);

    expect(engine.tokenCount).toBe(15);
  });

  it("estimates prefill from prompt tokens and request time", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    engine.startPrefill();
    engine.tick(2000);
    engine.recordDelta("x", undefined, {
      input: 100,
      cacheRead: 20,
      cacheWrite: 5,
    });

    expect(engine.prefillTokens).toBe(125);
    expect(engine.prefillMs).toBe(2000);
    expect(engine.prefillTps).toBe(62.5);
  });

  it("uses final prompt usage when first content has no usage", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    engine.startPrefill();
    engine.tick(2000);
    engine.stopPrefill({ output: 1 });
    expect(engine.prefillTps).toBe(0);

    engine.reconcilePrefill({ input: 200, cacheRead: 50 });

    expect(engine.prefillTokens).toBe(250);
    expect(engine.prefillTps).toBe(125);
  });

  it("keeps a captured prefill count when final usage is zero", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    engine.startPrefill();
    engine.tick(2000);
    engine.stopPrefill({ input: 100 });

    engine.reconcilePrefill({
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 1,
    });

    expect(engine.prefillTokens).toBe(100);
    expect(engine.prefillTps).toBe(50);
  });

  it("keeps a captured prefill count when final usage is partial", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    engine.startPrefill();
    engine.tick(2000);
    engine.stopPrefill({ input: 100, cacheRead: 50 });

    engine.reconcilePrefill({ input: 100, cacheRead: 0 });

    expect(engine.prefillTokens).toBe(150);
    expect(engine.prefillTps).toBe(75);
  });

  it("reports no prefill rate without timing or prompt tokens", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    expect(engine.prefillTps).toBe(0);

    engine.startPrefill();
    engine.tick(2000);
    engine.stopPrefill();
    expect(engine.prefillTps).toBe(0);
  });

  it("restarts prefill timing for each provider request", () => {
    const engine = makeEngine({ countStrategy: "direct" });
    engine.startPrefill();
    engine.tick(2000);
    engine.stopPrefill({ input: 100 });
    expect(engine.prefillTps).toBe(50);

    engine.startPrefill();
    engine.tick(1000);
    engine.stopPrefill({ input: 50 });
    expect(engine.prefillMs).toBe(1000);
    expect(engine.prefillTokens).toBe(50);
    expect(engine.prefillTps).toBe(50);
  });

  it("wires request, delta, and final-message prefill usage", () => {
    const settings = makeSettingsMock({ countStrategy: "direct" });
    const engine = new TimeMockedEngine(settings, 1000);
    engine.initialize();
    engine.start();
    const events = new EventManager(
      engine,
      { resetThrottle() {}, update() {} } as any,
      settings,
    );
    const ctx = { model: { provider: "test" } } as any;

    events.handleBeforeProviderRequest();
    engine.tick(2000);
    events.handleMessageUpdate(
      {
        assistantMessageEvent: {
          type: "text_delta",
          delta: "x",
          partial: {
            usage: { input: 100, cacheRead: 20, cacheWrite: 5, output: 1 },
          },
        },
      },
      ctx,
    );
    expect(engine.prefillTokens).toBe(125);
    expect(engine.prefillTps).toBe(62.5);

    events.handleMessageEnd({
      message: {
        role: "assistant",
        usage: { input: 200, cacheRead: 50, output: 1 },
      },
    });
    expect(engine.prefillTokens).toBe(250);
    expect(engine.prefillTps).toBe(125);
  });
});
