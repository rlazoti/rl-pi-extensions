import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import tokenSpeed from "../index.ts";

test("the managed entry point registers commands and lifecycle handlers", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "token-speed-extension-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  try {
    const commands = new Map<string, unknown>();
    const handlers = new Map<string, (...args: any[]) => any>();
    const pi = {
      registerCommand(name: string, command: unknown) {
        commands.set(name, command);
      },
      on(event: string, handler: (...args: any[]) => any) {
        handlers.set(event, handler);
      },
    } as unknown as ExtensionAPI;

    await tokenSpeed(pi);

    assert.deepEqual([...commands.keys()], ["tps"]);
    assert.deepEqual([...handlers.keys()].sort(), [
      "agent_end",
      "before_provider_request",
      "message_end",
      "message_start",
      "message_update",
      "session_shutdown",
      "session_start",
    ]);

    const statuses: Array<[string, string]> = [];
    const context = {
      model: { provider: "test-provider" },
      ui: {
        theme: { fg: (_color: string, text: string) => text },
        setStatus(key: string, text: string) {
          statuses.push([key, text]);
        },
        notify() {},
      },
    } as unknown as ExtensionContext;

    await handlers.get("session_start")?.({}, context);
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0][0], "tokenSpeed");
    handlers.get("session_shutdown")?.();
  } finally {
    if (previousAgentDir === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
    rmSync(agentDir, { recursive: true, force: true });
  }
});
