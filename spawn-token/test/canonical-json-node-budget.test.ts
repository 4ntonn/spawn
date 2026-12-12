import { describe, expect, it } from "vitest";
import { canonicalJson, LaunchError } from "../src/metadata.js";

describe("canonicalJson shared-object expansion", () => {
  it("refuses a shared-object DAG whose expansion exceeds the node budget", () => {
    // Each level references the previous object twice, so the input holds
    // 19 objects but canonical expansion visits 2^19 - 1 values. Without a
    // budget a few dozen levels expand to hundreds of megabytes before any
    // hash comparison can refuse the input.
    let value: unknown = { leaf: 1 };
    for (let i = 0; i < 18; i++) value = { a: value, b: value };
    let caught: unknown;
    try {
      canonicalJson(value);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe("NON_CANONICAL_VALUE");
  });

  it("still canonicalizes ordinary shared references and flat lists", () => {
    const shared = { x: 1 };
    expect(canonicalJson({ a: shared, b: shared })).toBe(
      '{"a":{"x":1},"b":{"x":1}}',
    );
    expect(canonicalJson(Array.from({ length: 1000 }, (_, i) => i))).toContain(
      ",999]",
    );
  });
});
