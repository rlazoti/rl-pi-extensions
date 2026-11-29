import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getPreset, PRESETS } from "./presets.ts";
import type { StatusLinePreset } from "./types.ts";

const ALL_PRESETS: StatusLinePreset[] = [
  "default",
  "minimal",
  "compact",
  "full",
  "nerd",
  "ascii",
  "custom",
];

describe("PRESETS", () => {
  it("exports a definition for every preset name", () => {
    for (const name of ALL_PRESETS) {
      assert.notEqual(PRESETS[name], undefined);
      assert.ok(PRESETS[name].separator);
      assert.equal(Array.isArray(PRESETS[name].leftSegments), true);
      assert.equal(Array.isArray(PRESETS[name].rightSegments), true);
    }
  });

  it("sets default-only fields where expected", () => {
    // Secondary segments only exist on the default preset.
    assert.deepEqual(PRESETS.default.secondarySegments, ["extension_statuses"]);
    assert.equal(PRESETS.minimal.secondarySegments, undefined);
  });

  it("keeps MINIMAL_COLORS muted", () => {
    assert.equal(PRESETS.minimal.colors?.pi, "dim");
    assert.equal(PRESETS.minimal.colors?.gitClean, "dim");
  });

  it("keeps NERD_COLORS vibrant", () => {
    assert.equal(PRESETS.nerd.colors?.pi, "accent");
    assert.equal(PRESETS.nerd.colors?.cost, "warning");
  });
});

describe("getPreset", () => {
  it("returns the matching preset when the name is known", () => {
    assert.equal(getPreset("minimal"), PRESETS.minimal);
    assert.equal(getPreset("nerd"), PRESETS.nerd);
  });

  it("falls back to default for unknown names", () => {
    assert.equal(getPreset("made-up" as StatusLinePreset), PRESETS.default);
  });
});
