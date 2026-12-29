import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import toolTrim from "./index.ts";

type Handler = (event: unknown, ctx: unknown) => void;

interface FakePi {
	/** Active tool set as the host would report it. */
	active: () => string[];
	/** Names passed to each setActiveTools call, in call order. */
	calls: string[][];
	/** Handlers registered per event name. */
	handlers: Map<string, Handler[]>;
	pi: ExtensionAPI;
}

function makeFakePi(initial: string[]): FakePi {
	let active = [...initial];
	const calls: string[][] = [];
	const handlers = new Map<string, Handler[]>();
	const pi = {
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			calls.push([...names]);
			active = [...names];
		},
		on: (event: string, handler: Handler) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
			return () => {};
		},
	} as unknown as ExtensionAPI;
	return { active: () => [...active], calls, handlers, pi };
}

function fire(fake: FakePi, event: string): void {
	const list = fake.handlers.get(event) ?? [];
	assert.ok(list.length > 0, `no handler registered for ${event}`);
	for (const handler of list) handler({}, {});
}

const BASE = ["read", "bash", "web_search", "source_check", "fetch_content", "get_search_content"];

test("toolTrim registers a session_start handler", () => {
	const fake = makeFakePi(BASE);
	toolTrim(fake.pi);
	assert.equal(fake.handlers.get("session_start")?.length, 1);
});

test("session_start removes source_check and keeps every other name", () => {
	const fake = makeFakePi(BASE);
	toolTrim(fake.pi);
	fire(fake, "session_start");
	assert.equal(fake.calls.length, 1, "setActiveTools must be called exactly once");
	assert.deepEqual(fake.calls[0], ["read", "bash", "web_search", "fetch_content", "get_search_content"]);
});

test("session_start without source_check calls setActiveTools never", () => {
	const fake = makeFakePi(["read", "bash", "web_search"]);
	toolTrim(fake.pi);
	fire(fake, "session_start");
	assert.equal(fake.calls.length, 0);
	assert.deepEqual(fake.active(), ["read", "bash", "web_search"]);
});

test("the new list never adds a name", () => {
	const fake = makeFakePi(BASE);
	toolTrim(fake.pi);
	fire(fake, "session_start");
	for (const call of fake.calls) {
		for (const name of call) assert.ok(BASE.includes(name), `unexpected name ${name}`);
	}
});

test("a repeated session_start pass is a no-op", () => {
	const fake = makeFakePi(BASE);
	toolTrim(fake.pi);
	fire(fake, "session_start");
	fire(fake, "session_start");
	assert.equal(fake.calls.length, 1, "second pass must not call setActiveTools");
});

test("an empty active set yields an empty list minus nothing extra", () => {
	const fake = makeFakePi(["source_check"]);
	toolTrim(fake.pi);
	fire(fake, "session_start");
	assert.deepEqual(fake.calls, [[]]);
});

test("agent_start trims again after a later rebuild re-adds source_check", () => {
	const fake = makeFakePi(BASE);
	toolTrim(fake.pi);
	fire(fake, "session_start");
	// pi-web-access's session_start handler runs after ours and rebuilds the
	// set from its recorded web-tool list, re-adding source_check.
	(fake.pi as unknown as { setActiveTools: (n: string[]) => void }).setActiveTools(BASE);
	fire(fake, "agent_start");
	const trimCalls = fake.calls.filter((names) => !names.includes("source_check"));
	assert.equal(trimCalls.length, 2, "session_start and agent_start must each trim exactly once");
	assert.deepEqual(trimCalls[1], ["read", "bash", "web_search", "fetch_content", "get_search_content"]);
	assert.deepEqual(fake.active(), ["read", "bash", "web_search", "fetch_content", "get_search_content"]);
});

test("agent_start without source_check calls setActiveTools never", () => {
	const fake = makeFakePi(["read", "bash", "fetch_content"]);
	toolTrim(fake.pi);
	fire(fake, "agent_start");
	assert.equal(fake.calls.length, 0);
});

test("agent_start also removes source_check when session_start already removed it and nothing re-added it", () => {
	const fake = makeFakePi(BASE);
	toolTrim(fake.pi);
	fire(fake, "session_start");
	fire(fake, "agent_start");
	assert.equal(fake.calls.length, 1, "only the session_start pass may call");
});
