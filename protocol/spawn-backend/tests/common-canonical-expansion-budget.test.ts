import { describe, expect, it } from "vitest";
import { canonical, hash } from "../src/common";

describe("canonical expansion budget", () => {
  it("refuses a shared-object DAG instead of expanding it", () => {
    // 22 distinct objects, but the canonical form has 2^21 leaves: on the
    // base code this returns tens of millions of characters.
    let dag: unknown = { v: "x" };
    for (let i = 0; i < 21; i++) dag = { a: dag, b: dag };
    expect(() => canonical(dag)).toThrow(TypeError);
    expect(() => hash(dag)).toThrow(TypeError);
  });

  it("refuses an array repeating one long string", () => {
    const big = "x".repeat(100_000);
    expect(() => canonical(Array(200).fill(big))).toThrow(TypeError);
  });

  it("refuses nesting past the depth cap instead of overflowing the stack", () => {
    let deep: unknown = 1;
    for (let i = 0; i < 2_000; i++) deep = [deep];
    expect(() => canonical(deep)).toThrow(TypeError);
  });

  it("refuses long strings arriving via toJSON or a boxed String", () => {
    const big = "x".repeat(100_000);
    // The unwrapped string expands like a stored one; charging only raw
    // strings let both shapes serialize ~20M characters.
    expect(() =>
      canonical(Array(200).fill({ toJSON: () => big })),
    ).toThrow(TypeError);
    expect(() => canonical(Array(200).fill(new String(big)))).toThrow(
      TypeError,
    );
    const overLimit = "x".repeat(2_097_153);
    expect(() => canonical({ toJSON: () => overLimit })).toThrow(TypeError);
    expect(() => canonical(new String(overLimit))).toThrow(TypeError);
    // A wrapped string within budget still encodes as before.
    expect(canonical({ toJSON: () => "ok" })).toBe('"ok"');
    expect(canonical(new String("ok"))).toBe('"ok"');
  });

  it("charges strings and keys at their escaped length", () => {
    // Each NUL encodes as the six characters \u0000, so 400,000 of them
    // materialize ~2.4M characters: past the 2,097,152 budget even though
    // the raw length is well under it.
    const escaped = "\u0000".repeat(400_000);
    expect(() => canonical(escaped)).toThrow(TypeError);
    expect(() => canonical({ [escaped]: 1 })).toThrow(TypeError);
    expect(() => canonical(new String(escaped))).toThrow(TypeError);
    expect(() => canonical({ toJSON: () => escaped })).toThrow(TypeError);
    // Escaped strings within budget still encode as before.
    expect(canonical("\u0000")).toBe('"\\u0000"');
    expect(canonical({ "a\nb": 1 })).toBe('{"a\\nb":1}');
  });

  it("charges number leaves at their encoded length", () => {
    // A maximum-length number encodes to 23 characters but was charged
    // one unit per visit: 20 shared arrays around it visit about 2.1M
    // nodes (inside the 2,097,152 budget) yet materialize roughly 27M
    // characters. Charging the encoded form refuses it like the string
    // DAG above.
    let dag: unknown = 1.7976931348623157e308;
    for (let i = 0; i < 20; i++) dag = [dag, dag];
    expect(() => canonical(dag)).toThrow(TypeError);
    expect(() => hash(dag)).toThrow(TypeError);
    // Ordinary numbers, booleans, null, and boxed primitives still
    // encode exactly as JSON.stringify does.
    expect(canonical([1.5, -0, 1e21, true, false, null])).toBe(
      "[1.5,0,1e+21,true,false,null]",
    );
    expect(canonical([Number.NaN, Number.POSITIVE_INFINITY])).toBe(
      "[null,null]",
    );
    expect(canonical([new Number(2), new Boolean(true)])).toBe("[2,true]");
  });

  it("still encodes ordinary, shared, and large legitimate inputs", () => {
    const shared = { b: 2, a: 1 };
    expect(canonical([shared, shared])).toBe(
      '[{"a":1,"b":2},{"a":1,"b":2}]',
    );
    const text = "y".repeat(200_000);
    expect(canonical({ message: text })).toBe(`{"message":"${text}"}`);
    expect(hash({ a: 1 })).toBe(hash({ a: 1 }));
  });
});
