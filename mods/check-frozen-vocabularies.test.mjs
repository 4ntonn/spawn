import test from "node:test";
import assert from "node:assert/strict";
import { KINDS, LICENSES, checkManifest } from "./check.mjs";

const valid = {
  schema_version: "spawn.mod.v1",
  id: "caption-fixture",
  version: 1,
  kind: "caption-style",
  name: "Caption Fixture",
  description: "A fixture for validating caption styles.",
  author: "someone",
  license: "MIT",
  content: {
    enabled: true,
    font: "sans",
    font_size: 72,
    text_color: "#FFFFFF",
    highlight_color: "#FF3EA5",
    outline_color: "#000000",
    outline_width: 2,
    shadow: 1,
    x_pct: 50,
    y_pct: 50,
    words_per_group: 2,
    uppercase: true,
    animation: "pop",
    animation_ms: 120,
  },
};

test("the mod kind and license vocabularies cannot be widened through their exports", () => {
  assert.equal(Object.isFrozen(KINDS), true);
  assert.equal(Object.isFrozen(LICENSES), true);
  assert.throws(() => KINDS.push("evil-kind"), TypeError);
  assert.throws(() => LICENSES.push("Proprietary"), TypeError);
  assert.deepEqual(checkManifest(structuredClone(valid)), []);
  const widened = { ...structuredClone(valid), kind: "evil-kind", license: "Proprietary", content: { anything: true } };
  const errors = checkManifest(widened);
  assert.ok(errors.some((error) => error.includes(".kind:")));
  assert.ok(errors.some((error) => error.includes(".license:")));
});
