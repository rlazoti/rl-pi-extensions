import assert from "node:assert/strict";
import {
  afterEach,
  beforeEach,
  describe,
  it as nodeIt,
} from "node:test";

/**
 * Small Node test adapter for the upstream Vitest suite.
 *
 * The extension uses the repository's Node test runner. This module keeps the
 * upstream tests readable without adding Vitest as a runtime dependency.
 */
type AnyFunction = (...args: any[]) => any;
type MockFunction = AnyFunction & {
  mock: { calls: any[][]; invocationCallOrder: number[] };
  mockClear: () => MockFunction;
  mockImplementation: (implementation: AnyFunction) => MockFunction;
  __tokenSpeedSpy?: boolean;
};

const mocks = new Set<MockFunction>();
const restorers: (() => void)[] = [];
let invocationCounter = 0;

function makeMock(implementation?: AnyFunction): MockFunction {
  let currentImplementation = implementation;
  const calls: any[][] = [];
  const invocationCallOrder: number[] = [];
  const fn = function (this: unknown, ...args: any[]) {
    calls.push(args);
    invocationCallOrder.push(++invocationCounter);
    return currentImplementation?.apply(this, args);
  } as MockFunction;
  fn.mock = { calls, invocationCallOrder };
  fn.mockClear = () => {
    calls.length = 0;
    invocationCallOrder.length = 0;
    return fn;
  };
  fn.mockImplementation = (next: AnyFunction) => {
    currentImplementation = next;
    return fn;
  };
  mocks.add(fn);
  return fn;
}

function spyOn(object: Record<string, any>, key: string): MockFunction {
  const original = object[key];
  if (typeof original !== "function") {
    throw new TypeError(`Cannot spy on non-function property ${key}`);
  }
  if (original.__tokenSpeedSpy) return original;
  const spy = makeMock(function (this: unknown, ...args: any[]) {
    return original.apply(this, args);
  });
  spy.__tokenSpeedSpy = true;
  object[key] = spy;
  restorers.push(() => {
    object[key] = original;
  });
  return spy;
}

afterEach(() => {
  for (const restore of restorers.splice(0)) restore();
});

const vi = {
  fn: (implementation?: AnyFunction) => makeMock(implementation),
  spyOn,
  clearAllMocks: () => {
    for (const fn of mocks) fn.mockClear();
  },
  hoisted: <T>(factory: () => T): T => factory(),
};

const stringContainingMarker = Symbol("stringContaining");
type StringContaining = {
  [stringContainingMarker]: true;
  value: string;
  negated: boolean;
};

function stringContaining(value: string, negated = false): StringContaining {
  return { [stringContainingMarker]: true, value, negated };
}

function isStringContaining(value: unknown): value is StringContaining {
  return typeof value === "object" && value !== null && stringContainingMarker in value;
}

function deepMatch(actual: unknown, expected: unknown): boolean {
  if (isStringContaining(expected)) {
    const contains = typeof actual === "string" && actual.includes(expected.value);
    return expected.negated ? !contains : contains;
  }
  if (Object.is(actual, expected)) return true;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length &&
      expected.every((item, index) => deepMatch(actual[index], item));
  }
  if (typeof expected === "object" && expected !== null) {
    if (typeof actual !== "object" || actual === null) return false;
    // Vitest's toEqual ignores object properties whose value is undefined.
    const expectedKeys = Object.keys(expected).filter(
      (key) => (expected as Record<string, unknown>)[key] !== undefined,
    );
    const actualKeys = Object.keys(actual).filter(
      (key) => (actual as Record<string, unknown>)[key] !== undefined,
    );
    return expectedKeys.length === actualKeys.length &&
      expectedKeys.every((key) =>
        Object.prototype.hasOwnProperty.call(actual, key) &&
        deepMatch((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key]),
      );
  }
  return false;
}

function makeExpect(actual: any, negated = false): any {
  const check = (condition: boolean, message: string) => {
    if (negated ? condition : !condition) assert.fail(message);
  };
  return {
    get not() {
      return makeExpect(actual, !negated);
    },
    toBe(expected: unknown) {
      check(Object.is(actual, expected), `Expected ${String(actual)} ${negated ? "not " : ""}to be ${String(expected)}`);
    },
    toEqual(expected: unknown) {
      const equal = deepMatch(actual, expected);
      if (!negated && !equal) assert.deepStrictEqual(actual, expected);
      check(equal, "Expected values not to be equal");
    },
    toContain(expected: unknown) {
      const contains = typeof actual === "string"
        ? actual.includes(String(expected))
        : Array.isArray(actual) && actual.some((item) => deepMatch(item, expected));
      check(contains, `Expected value ${negated ? "not " : ""}to contain ${String(expected)}`);
    },
    toHaveLength(expected: number) {
      check(actual?.length === expected, `Expected length ${expected}, received ${actual?.length}`);
    },
    toBeNull() {
      check(actual === null, `Expected ${String(actual)} ${negated ? "not " : ""}to be null`);
    },
    toBeUndefined() {
      check(actual === undefined, `Expected value ${negated ? "not " : ""}to be undefined`);
    },
    toBeDefined() {
      check(actual !== undefined, `Expected value ${negated ? "not " : ""}to be defined`);
    },
    toBeGreaterThan(expected: number) {
      check(actual > expected, `Expected ${actual} > ${expected}`);
    },
    toBeGreaterThanOrEqual(expected: number) {
      check(actual >= expected, `Expected ${actual} >= ${expected}`);
    },
    toBeLessThan(expected: number) {
      check(actual < expected, `Expected ${actual} < ${expected}`);
    },
    toBeLessThanOrEqual(expected: number) {
      check(actual <= expected, `Expected ${actual} <= ${expected}`);
    },
    toBeCloseTo(expected: number, precision = 2) {
      check(Math.abs(actual - expected) < Math.pow(10, -precision) / 2, `Expected ${actual} to be close to ${expected}`);
    },
    toThrow(expected?: string | RegExp) {
      let thrown: unknown;
      try {
        actual();
      } catch (error) {
        thrown = error;
      }
      const matches = thrown !== undefined && (expected === undefined ||
        (typeof expected === "string" && String((thrown as Error).message).includes(expected)) ||
        (expected instanceof RegExp && expected.test(String((thrown as Error).message))));
      check(matches, `Expected function ${negated ? "not " : ""}to throw`);
    },
    toHaveBeenCalled() {
      check(actual.mock.calls.length > 0, `Expected mock ${negated ? "not " : ""}to have been called`);
    },
    toHaveBeenCalledTimes(expected: number) {
      check(actual.mock.calls.length === expected, `Expected ${expected} calls, received ${actual.mock.calls.length}`);
    },
    toHaveBeenCalledOnce() {
      check(actual.mock.calls.length === 1, `Expected one call, received ${actual.mock.calls.length}`);
    },
    toHaveBeenCalledWith(...expected: unknown[]) {
      const found = actual.mock.calls.some((call: unknown[]) => deepMatch(call, expected));
      check(found, `Expected a call with ${JSON.stringify(expected)}`);
    },
    get resolves() {
      return {
        toBe: async (expected: unknown) => {
          const resolved = await actual;
          check(Object.is(resolved, expected), `Expected ${String(resolved)} to be ${String(expected)}`);
        },
        toEqual: async (expected: unknown) => {
          const resolved = await actual;
          const equal = deepMatch(resolved, expected);
          if (!negated && !equal) assert.deepStrictEqual(resolved, expected);
          check(equal, "Expected values not to be equal");
        },
      };
    },
  };
}

const expect = Object.assign(
  (actual: unknown) => makeExpect(actual),
  {
    stringContaining: (value: string) => stringContaining(value),
    not: {
      stringContaining: (value: string) => stringContaining(value, true),
    },
  },
);

function formatTitle(title: string, args: unknown[]): string {
  let index = 0;
  return title.replace(/%[sdifjoO%]/g, (token) => {
    if (token === "%%") return "%";
    if (index >= args.length) return token;
    const value = args[index++];
    return typeof value === "object" && value !== null ? JSON.stringify(value) : String(value);
  });
}

function testOptions(options: unknown): any {
  return typeof options === "number" ? { timeout: options } : options;
}

const it = Object.assign(
  (name: string, fn: AnyFunction, options?: unknown) => nodeIt(name, testOptions(options), fn),
  {
    each: (cases: readonly unknown[]) => (name: string, fn: AnyFunction, options?: unknown) => {
      for (const row of cases) {
        const args = Array.isArray(row) ? row : [row];
        nodeIt(formatTitle(name, args), testOptions(options), () => fn(...args));
      }
    },
  },
);

export { afterEach, beforeEach, describe, expect, it, vi };
