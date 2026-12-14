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

  it("refuses a repeated long string whose expansion exceeds the character budget", () => {
    // Node count alone does not bound the output: 1,000 references to one
    // 2,000-character string visit only ~1,001 nodes but expand to a
    // ~2 MB canonical string before any hash comparison can refuse it.
    const shared = "x".repeat(2_000);
    let caught: unknown;
    try {
      canonicalJson(Array.from({ length: 1_000 }, () => shared));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe("NON_CANONICAL_VALUE");
    // A long string within the budget still canonicalizes.
    expect(canonicalJson({ note: shared })).toContain(shared);
  });


  it("charges strings at their encoded length, not their raw length", () => {
    // A control character encodes as six characters (\u0000), so charging
    // raw length lets 500 references to one 2,000-character string of
    // controls spend exactly the 1,000,000-character budget while
    // materializing roughly 6 MB of canonical JSON.
    const shared = "\u0000".repeat(2_000);
    let caught: unknown;
    try {
      canonicalJson(Array.from({ length: 500 }, () => shared));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe("NON_CANONICAL_VALUE");
    // The same string once is well within the encoded budget.
    expect(canonicalJson({ note: shared })).toContain("\\u0000");
  });

  it("charges number leaves at their encoded length", () => {
    // Number leaves were charged nothing against the character budget:
    // 100,000 maximum-length safe integers visit ~100,001 nodes (inside
    // the node budget) but materialize roughly 1.7 MB of canonical JSON.
    let caught: unknown;
    try {
      canonicalJson(
        Array.from({ length: 100_000 }, () => Number.MAX_SAFE_INTEGER),
      );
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
