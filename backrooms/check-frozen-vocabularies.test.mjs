import test from "node:test";
import assert from "node:assert/strict";
import { CAPABILITIES, KIND_MINIMUM, ROLES_BY_KIND } from "./check.mjs";

test("the backroom role, capability and minimum vocabularies cannot be widened or weakened through their exports", () => {
  assert.equal(Object.isFrozen(ROLES_BY_KIND), true);
  assert.equal(Object.isFrozen(CAPABILITIES), true);
  assert.equal(Object.isFrozen(KIND_MINIMUM), true);
  for (const roles of Object.values(ROLES_BY_KIND)) assert.equal(Object.isFrozen(roles), true);
  for (const minimum of Object.values(KIND_MINIMUM)) assert.equal(Object.isFrozen(minimum), true);
  assert.throws(() => CAPABILITIES.push("evil.capability"), TypeError);
  assert.throws(() => ROLES_BY_KIND.coding.push("evil-role"), TypeError);
  assert.throws(() => { KIND_MINIMUM.coding.length = 0; }, TypeError);
  assert.deepEqual(ROLES_BY_KIND.coding, ["builder", "reviewer"]);
  assert.deepEqual(KIND_MINIMUM.coding, ["text.generate", "coding.diff_review"]);
});
