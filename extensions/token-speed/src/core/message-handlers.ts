import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Renderer } from "../ui/renderer.js";
import type { TokenSpeedEngine } from "./engine.js";
import type { MessageHandler, MessageUpdatePayload } from "./message-handler.js";

/**
 * Handles stream-start events (text_start, thinking_start, toolcall_start).
 *
 * Applies provider overrides, stops the TTFT timer, and starts the engine.
 */
export class StreamStartHandler implements MessageHandler {
  readonly types = ["text_start", "thinking_start", "toolcall_start"];

  private readonly engine: TokenSpeedEngine;
  private readonly getProvider: (ctx: ExtensionContext) => string | undefined;
  constructor(
    engine: TokenSpeedEngine,
    getProvider: (ctx: ExtensionContext) => string | undefined,
  ) {
    this.engine = engine;
    this.getProvider = getProvider;
  }

  handle(event: MessageUpdatePayload, ctx: ExtensionContext): void {
    this.engine.stopPrefill(event.assistantMessageEvent.partial?.usage);
    this.engine.applyProvider(this.getProvider(ctx));
    this.engine.stopTTFT();
    this.engine.start();
  }
}

/**
 * Handles content/delta events (text_delta, thinking_delta).
 *
 * Records the token delta and triggers a renderer update.
 */
export class DeltaHandler implements MessageHandler {
  readonly types = ["text_delta", "thinking_delta"];

  private readonly engine: TokenSpeedEngine;
  private readonly renderer: Renderer;
  constructor(
    engine: TokenSpeedEngine,
    renderer: Renderer,
  ) {
    this.engine = engine;
    this.renderer = renderer;
  }

  handle(event: MessageUpdatePayload, ctx: ExtensionContext): void {
    this.engine.recordDelta(
      event.assistantMessageEvent.delta ?? "",
      event.assistantMessageEvent.partial?.usage?.output,
      event.assistantMessageEvent.partial?.usage,
    );
    this.renderer.update(ctx);
  }
}

/**
 * Handles tool call delta events.
 *
 * Counts every assistant tool-call delta — the model generates all tool
 * arguments during decoding, so they all consume output tokens.
 */
export class ToolcallDeltaHandler implements MessageHandler {
  readonly types = ["toolcall_delta"];

  private readonly engine: TokenSpeedEngine;
  private readonly renderer: Renderer;
  constructor(
    engine: TokenSpeedEngine,
    renderer: Renderer,
  ) {
    this.engine = engine;
    this.renderer = renderer;
  }

  handle(event: MessageUpdatePayload, ctx: ExtensionContext): void {
    const toolCall =
      event.assistantMessageEvent.partial?.content?.[
        event.assistantMessageEvent.contentIndex ?? 0
      ];
    if (toolCall?.type !== "toolCall") return;

    this.engine.recordDelta(
      event.assistantMessageEvent.delta ?? "",
      event.assistantMessageEvent.partial?.usage?.output,
      event.assistantMessageEvent.partial?.usage,
    );
    this.renderer.update(ctx);
  }
}

/**
 * Handles tool call end events.
 *
 * Pauses the engine to exclude tool-execution time from TPS averages.
 */
export class ToolcallEndHandler implements MessageHandler {
  readonly types = ["toolcall_end"];

  private readonly engine: TokenSpeedEngine;
  constructor(engine: TokenSpeedEngine) {
    this.engine = engine;
  }

  handle(event: MessageUpdatePayload): void {
    const toolCall =
      event.assistantMessageEvent.partial?.content?.[
        event.assistantMessageEvent.contentIndex ?? 0
      ];
    if (toolCall?.type !== "toolCall") return;

    this.engine.pause();
  }
}
