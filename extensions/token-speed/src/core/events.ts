import type {
  AgentEndEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { SettingsProvider } from "../config/types.js";
import { Renderer } from "../ui/renderer.js";
import { TokenSpeedEngine, type PromptUsage } from "./engine.js";
import type { MessageUpdatePayload } from "./message-handler.js";
import { MessageHandlerRegistry } from "./message-handler.js";
import {
  DeltaHandler,
  StreamStartHandler,
  ToolcallDeltaHandler,
  ToolcallEndHandler,
} from "./message-handlers.js";

/**
 * Manages all Pi event subscriptions for the token-speed extension.
 */
export class EventManager {
  private readonly registry: MessageHandlerRegistry;

  private readonly engine: TokenSpeedEngine;
  private readonly renderer: Renderer;
  private readonly settings: SettingsProvider;
  constructor(
    engine: TokenSpeedEngine,
    renderer: Renderer,
    settings: SettingsProvider,
  ) {
    this.engine = engine;
    this.renderer = renderer;
    this.settings = settings;

    this.registry = new MessageHandlerRegistry();
    this.registry.register(
      new StreamStartHandler(engine, (ctx) => ctx.model?.provider),
    );
    this.registry.register(new DeltaHandler(engine, renderer));
    this.registry.register(new ToolcallDeltaHandler(engine, renderer));
    this.registry.register(new ToolcallEndHandler(engine));
  }

  /**
   * Initializes the engine and renderer for a new session.
   *
   * @param ctx The Pi extension context.
   */
  async handleSessionStart(ctx: ExtensionContext): Promise<void> {
    await this.settings.initialize();
    const errors = this.settings.getErrors();

    if (errors.length > 0) {
      const message = ["[pi-token-speed]", ...errors].join("\n");
      ctx.ui.notify(message, "warning");
    }

    this.engine.initialize();
    this.engine.applyProvider(ctx.model?.provider);
    this.renderer.initialize(ctx);
    this.renderer.resetThrottle();
  }

  /**
   * Stops the engine when the session shuts down.
   */
  handleSessionShutdown(): void {
    this.engine.stop();
  }

  /** Starts timing the next provider request. */
  handleBeforeProviderRequest(): void {
    this.engine.startPrefill();
  }

  /**
   * Starts TTFT measurement for user messages and begins streaming for assistant messages.
   *
   * @param event The message_start event payload.
   */
  handleMessageStart(event: { message?: { role?: string } }): void {
    if (event.message?.role === "user") {
      this.engine.startTTFT();
      // Fallback for hosts without before_provider_request. The request hook
      // replaces this timer with the actual request start when available.
      this.engine.startPrefill();
    }
    if (event.message?.role === "assistant") {
      this.engine.startMessage();
    }
  }

  /**
   * Finalizes one assistant response and excludes the inter-response gap.
   */
  handleMessageEnd(event: {
    message?: { role?: string; usage?: PromptUsage };
  }): void {
    if (event.message?.role === "assistant") {
      this.engine.reconcilePrefill(event.message.usage);
      this.engine.finishMessage(event.message.usage?.output);
    }
  }

  /**
   * Routes message update events through the handler registry.
   *
   * @param event The message_update event payload.
   * @param ctx The Pi extension context.
   */
  handleMessageUpdate(
    event: MessageUpdatePayload,
    ctx: ExtensionContext,
  ): void {
    this.registry.handle(event, ctx);
  }

  /**
   * Reconciles the total token count, stops streaming, and updates the renderer.
   *
   * @param event The message_end event payload.
   * @param ctx The Pi extension context.
   */
  handleAgentEnd(event: AgentEndEvent, ctx: ExtensionContext): void {
    // message_end normally supplies this usage. Keep a final fallback for
    // hosts that omit that event.
    for (let i = event.messages.length - 1; i >= 0; i--) {
      const message = event.messages[i];
      if (message.role === "assistant") {
        this.engine.reconcilePrefill(message.usage);
        break;
      }
    }
    this.engine.stop();

    // Tool execution output is not decode output. Count only assistant
    // responses in the decode average. A missing or zero report can mean
    // that the provider did not supply usage, so do not replace fallback
    // counts for the other responses with an incomplete total.
    let outputTokens = 0;
    let assistantCount = 0;
    let hasCompleteOutputUsage = true;
    for (const message of event.messages) {
      if (message.role !== "assistant") continue;
      assistantCount++;
      const output = message.usage?.output;
      if (
        typeof output !== "number" ||
        !Number.isFinite(output) ||
        output <= 0
      ) {
        hasCompleteOutputUsage = false;
      } else {
        outputTokens += output;
      }
    }

    if (assistantCount > 0 && hasCompleteOutputUsage) {
      this.engine.reconcileTotal(outputTokens);
    }
    this.renderer.resetThrottle();
    this.renderer.update(ctx);
  }
}
