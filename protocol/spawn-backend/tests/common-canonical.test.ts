import { describe, expect, it } from "vitest";
import { canonical, hash, remoteDomainError } from "../src/common";

// Canonical JSON is used for commission operation and acceptance digests.
// An optional field explicitly set to undefined must not change the digest.
describe("canonical digests ignore undefined optional fields", () => {
  it("omits undefined object members like JSON.stringify", () => {
    expect(canonical({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it("hashes an explicit undefined member the same as an omitted one", () => {
    expect(hash({ a: undefined, b: 1 })).toBe(hash({ b: 1 }));
  });

  it("serializes undefined array holes as null like JSON.stringify", () => {
    expect(canonical([1, undefined, 3])).toBe("[1,null,3]");
  });

  it("serializes sparse array holes and non-JSON elements as null like JSON.stringify", () => {
    const sparse: unknown[] = [];
    sparse[0] = 1;
    sparse[2] = 3;
    expect(canonical(sparse)).toBe("[1,null,3]");
    expect(canonical(new Array(2))).toBe("[null,null]");
    expect(canonical([1, () => {}, Symbol("s"), 3])).toBe("[1,null,null,3]");
  });

  it("omits function and symbol object members like JSON.stringify", () => {
    expect(canonical({ a: () => {}, b: Symbol("s"), c: 1 })).toBe('{"c":1}');
    expect(hash({ a: () => {}, b: Symbol("s"), c: 1 })).toBe(hash({ c: 1 }));
  });

  it("snapshots array length and reads each array element and object property once", () => {
    const mutatingGetter: unknown[] = [];
    let reads = 0;
    Object.defineProperty(mutatingGetter, 0, {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 7 : undefined;
      },
    });
    expect(canonical(mutatingGetter)).toBe("[7]");
    expect(reads).toBe(1);

    const appendingGetter: unknown[] = [];
    Object.defineProperty(appendingGetter, 0, {
      enumerable: true,
      get() {
        appendingGetter.push(8);
        return 7;
      },
    });
    expect(canonical(appendingGetter)).toBe("[7]");

    let propReads = 0;
    const obj: Record<string, unknown> = {};
    Object.defineProperty(obj, "a", {
      enumerable: true,
      get() {
        propReads += 1;
        return propReads === 1 ? 7 : undefined;
      },
    });
    expect(canonical(obj)).toBe('{"a":7}');
    expect(propReads).toBe(1);
  });

  it("honors toJSON() on Date and custom objects without collapsing distinct dates to empty objects", () => {
    const d1 = new Date("2026-12-01T00:00:00.000Z");
    const d2 = new Date("2026-12-02T00:00:00.000Z");
    expect(canonical(d1)).toBe('"2026-12-01T00:00:00.000Z"');
    expect(canonical(new Date(NaN))).toBe("null");
    expect(hash({ at: d1 })).not.toBe(hash({ at: d2 }));
    expect(hash({ at: d1 })).not.toBe(hash({ at: {} }));
    expect(canonical({ a: { toJSON: () => undefined }, b: 1 })).toBe('{"b":1}');
    expect(canonical([{ toJSON: () => undefined }, { toJSON: (k: string) => ({ k, z: 1, a: 2 }) }])).toBe(
      '[null,{"a":2,"k":"1","z":1}]',
    );
  });

  it("throws TypeError on circular structures while allowing shared non-cyclic references", () => {
    const shared = { b: 2, a: 1 };
    expect(canonical([shared, shared])).toBe('[{"a":1,"b":2},{"a":1,"b":2}]');

    const cyclicObj: Record<string, unknown> = { a: 1 };
    cyclicObj.self = cyclicObj;
    expect(() => canonical(cyclicObj)).toThrow(TypeError);

    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    expect(() => canonical(cyclicArr)).toThrow(TypeError);
  });
});

describe("remoteDomainError field normalization", () => {
  it("falls back to the code when the remote message is whitespace-only", () => {
    for (const message of ["   ", "\t\n"]) {
      const err = remoteDomainError(
        502,
        { code: "UPSTREAM_ERROR", message },
        "FALLBACK_CODE",
      );
      expect(err.message).toBe("UPSTREAM_ERROR");
    }
    const padded = remoteDomainError(
      502,
      { code: "UPSTREAM_ERROR", message: " boom " },
      "FALLBACK_CODE",
    );
    expect(padded.message).toBe(" boom ");
  });

  it("falls back when code is blank or non-string and sanitizes non-string message and non-boolean retryable", () => {
    const err = remoteDomainError(
      502,
      { code: "   ", message: 123 as never, retryable: "yes" as never, details: { ok: true } },
      "UPSTREAM_ERROR",
    );
    expect(err.code).toBe("UPSTREAM_ERROR");
    expect(err.message).toBe("UPSTREAM_ERROR");
    expect(err.retryable).toBe(false);
    expect(err.envelope).toEqual({ retryable: undefined, details: { ok: true } });

    const nonStringCode = remoteDomainError(
      500,
      { code: 42 as never, message: "", retryable: 1 as never },
      "FALLBACK_CODE",
    );
    expect(nonStringCode.code).toBe("FALLBACK_CODE");
    expect(nonStringCode.message).toBe("FALLBACK_CODE");
    expect(nonStringCode.retryable).toBe(false);
  });

  it("falls back when code or message renders as nothing, and an invisible suffix cannot evade the beta shortfall rule", () => {
    for (const blankOnly of ["\u200b", "\u2800\u0085", "\u0007", "\uFFF9", "\u{13430}"]) {
      const err = remoteDomainError(
        502,
        { code: blankOnly, message: blankOnly },
        "FALLBACK_CODE",
      );
      expect(err.code).toBe("FALLBACK_CODE");
      expect(err.message).toBe("FALLBACK_CODE");
    }
    const disguised = remoteDomainError(
      402,
      { code: "BETA_TOKEN_REQUIRED\u200b", retryable: true },
      "FALLBACK_CODE",
    );
    expect(disguised.code).toBe("BETA_TOKEN_REQUIRED");
    expect(disguised.retryable).toBe(false);
    expect(disguised.envelope).toEqual({ retryable: true });
    const shaped = remoteDomainError(
      502,
      { code: "UPSTREAM_ERROR", message: "گزارش پژوهش‌گران" },
      "FALLBACK_CODE",
    );
    expect(shaped.message).toBe("گزارش پژوهش‌گران");
  });
});
