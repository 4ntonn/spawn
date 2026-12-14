import { describe, expect, it } from "vitest";
import { canonicalJson, LaunchError } from "../src/metadata.js";

describe("canonicalJson nesting depth", () => {
  it("refuses a deeply nested array with the typed error, not a stack overflow", () => {
    // 50,000 levels stay far inside the node and character budgets, so
    // without a depth cap serializeCanonical recursed until V8 threw an
    // uncaught RangeError instead of the LaunchError callers handle.
    let value: unknown = 1;
    for (let i = 0; i < 50_000; i++) value = [value];
    let caught: unknown;
    try {
      canonicalJson(value);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe("NON_CANONICAL_VALUE");
  });

  it("refuses a deeply nested object the same way", () => {
    let value: unknown = 1;
    for (let i = 0; i < 50_000; i++) value = { nested: value };
    let caught: unknown;
    try {
      canonicalJson(value);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe("NON_CANONICAL_VALUE");
  });

  it("still canonicalizes ordinarily nested values", () => {
    let value: unknown = 1;
    for (let i = 0; i < 16; i++) value = [value];
    expect(canonicalJson(value)).toBe(
      "[".repeat(16) + "1" + "]".repeat(16),
    );
    expect(canonicalJson({ a: { b: [{ c: 1 }] } })).toBe(
      '{"a":{"b":[{"c":1}]}}',
    );
  });
});
