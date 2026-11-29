import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ansi, fgOnly, getFgAnsiCode } from "./colors.ts";

describe("ansi", () => {
  it("builds 24-bit background codes", () => {
    assert.equal(ansi.getBgAnsi(10, 20, 30), "\x1b[48;2;10;20;30m");
  });

  it("builds 24-bit foreground codes", () => {
    assert.equal(ansi.getFgAnsi(1, 2, 3), "\x1b[38;2;1;2;3m");
  });

  it("builds 256-color foreground codes", () => {
    assert.equal(ansi.getFgAnsi256(42), "\x1b[38;5;42m");
  });

  it("exposes a reset sequence", () => {
    assert.equal(ansi.reset, "\x1b[0m");
  });
});

describe("getFgAnsiCode", () => {
  it("returns a 256-color code for numeric theme entries", () => {
    assert.equal(getFgAnsiCode("sep"), "\x1b[38;5;244m");
  });

  it("returns a 24-bit code for hex theme entries", () => {
    assert.equal(getFgAnsiCode("model"), "\x1b[38;2;215;135;175m");
    assert.equal(getFgAnsiCode("path"), "\x1b[38;2;0;175;175m");
    assert.equal(getFgAnsiCode("gitClean"), "\x1b[38;2;95;175;95m");
    assert.equal(getFgAnsiCode("accent"), "\x1b[38;2;254;188;56m");
  });

  it("returns an empty string for unknown color names", () => {
    assert.equal(getFgAnsiCode("missing" as any), "");
  });
});

describe("fgOnly", () => {
  it("prefixes the ANSI code when the color resolves", () => {
    assert.equal(fgOnly("sep", "hi"), "\x1b[38;5;244mhi");
  });

  it("returns the text untouched when the color is unknown", () => {
    assert.equal(fgOnly("missing" as any, "hi"), "hi");
  });
});
