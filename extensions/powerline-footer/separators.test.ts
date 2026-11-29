/**
 * getSeparator: which glyph pair each style claims. The character set is passed
 * in, so these cases say what a style means instead of what the running
 * terminal's font happens to provide — the same rule is what the bar shows on a
 * machine with no Nerd Font, and it must not depend on guessing that here.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getSeparator } from "./separators.ts";
import type { SeparatorChars } from "./icons.ts";

/** Distinct on purpose: a swapped left/right or a reused glyph fails a test. */
const CHARS: SeparatorChars = {
  powerlineLeft: "PL",
  powerlineRight: "PR",
  powerlineThinLeft: "TL",
  powerlineThinRight: "TR",
  slash: "/",
  pipe: "|",
  block: "#",
  space: " ",
  asciiLeft: ">",
  asciiRight: "<",
  dot: ".",
};

describe("getSeparator", () => {
  it("returns the expected separator definitions for every supported style", () => {
    assert.deepEqual(getSeparator("powerline", CHARS), {
      left: "PL",
      right: "PR",
      endCaps: { left: "PR", right: "PL", useBgAsFg: true },
    });

    assert.deepEqual(getSeparator("powerline-thin", CHARS), {
      left: "TL",
      right: "TR",
      endCaps: { left: "PR", right: "PL", useBgAsFg: true },
    });

    assert.deepEqual(getSeparator("slash", CHARS), { left: " / ", right: " / " });
    assert.deepEqual(getSeparator("pipe", CHARS), { left: " | ", right: " | " });
    assert.deepEqual(getSeparator("block", CHARS), { left: "#", right: "#" });
    assert.deepEqual(getSeparator("none", CHARS), { left: " ", right: " " });
    assert.deepEqual(getSeparator("ascii", CHARS), { left: ">", right: "<" });
    assert.deepEqual(getSeparator("dot", CHARS), { left: ".", right: "." });
  });

  it("uses fixed glyphs for the two styles that ignore the character set", () => {
    // chevron and star are drawn the same on every font, so a character set
    // without them must not make them disappear or fall back.
    assert.deepEqual(getSeparator("chevron", CHARS), { left: "›", right: "‹" });
    assert.deepEqual(getSeparator("star", CHARS), { left: "✦", right: "✦" });
  });

  it("falls back to powerline-thin for unknown styles", () => {
    assert.deepEqual(getSeparator("unknown" as never, CHARS), {
      left: "TL",
      right: "TR",
      endCaps: { left: "PR", right: "PL", useBgAsFg: true },
    });
  });

  it("carries the injected character set through the fallback", () => {
    // Re-reading the real set here would silently make the fallback depend on
    // the test machine's TERM_PROGRAM.
    const fallback = getSeparator("nonsense" as never, { ...CHARS, powerlineThinLeft: "X" });
    assert.equal(fallback.left, "X");
  });

  it("reads the real character set when none is passed", () => {
    // The seam's default is the production path; pin that it is still there.
    const real = getSeparator("powerline");
    assert.equal(typeof real.left, "string");
    assert.ok(real.endCaps, "endCaps are what makes the bar's first cell slant");
    assert.equal(real.endCaps?.useBgAsFg, true);
  });
});
