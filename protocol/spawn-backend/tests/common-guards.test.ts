import { describe, expect, it } from "vitest";
import { canonical, hash, noSecrets, publicErrorFields, remoteDomainError } from "../src/common";

describe("common.ts guards", () => {
  it("noSecrets rejects hyphenated sk- API keys, RFC 6750 Bearer tokens, and non-string values", () => {
    expect(noSecrets("ordinary text about sk-test short ids")).toBe(true);
    expect(noSecrets("use sk-proj-AbCdEf1234567890")).toBe(false);
    expect(noSecrets("key=sk-ant-api03-1234567890abcdef")).toBe(false);
    expect(noSecrets("Authorization: Bearer ab+/cd1234567890==")).toBe(false);
    expect(noSecrets("Authorization: Bearer a~b/c+d1234567890=")).toBe(false);
    expect(noSecrets(null as never)).toBe(false);
    expect(noSecrets(undefined as never)).toBe(false);
  });

  it("noSecrets rejects unlabeled Stripe, GitHub and AWS credential shapes the mods/backrooms checkers refuse", () => {
    expect(noSecrets(`use sk_live_${"a1".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use sk_test_${"b2".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use pk_live_${"c3".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use pk_test_${"c3".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use rk_live_${"d4".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`use rk_test_${"d4".repeat(12)} here`)).toBe(false);
    expect(noSecrets(`token ghp_${"c3".repeat(18)}`)).toBe(false);
    expect(noSecrets(`token gho_${"c3".repeat(18)}`)).toBe(false);
    expect(noSecrets(`token github_pat_${"d4".repeat(14)}`)).toBe(false);
    expect(noSecrets(`key AKIA${"E5".repeat(8)}`)).toBe(false);
    expect(noSecrets(`key ASIA${"E5".repeat(8)}`)).toBe(false);
    // Short lookalikes and ordinary prose still pass.
    expect(noSecrets("sk_live_short and ghp_short ids")).toBe(true);
    expect(noSecrets("ordinary text about tokens and keys")).toBe(true);
  });

  it("noSecrets matches AWS key ids case-sensitively, like the mods/backrooms checkers", () => {
    // AWS key ids are upper-case. Real lower-case hostnames such as
    // asianamericanstudies.cornell.edu are four letters plus 16 more, and must pass.
    expect(noSecrets("Source: https://asianamericanstudies.cornell.edu/about-us")).toBe(true);
    expect(noSecrets("akiaexamplelowercase and asiaexamplelowercase")).toBe(true);
    expect(noSecrets(`key ASIA${"E5".repeat(8)}`)).toBe(false);
  });

  it("remoteDomainError enforces non-retryable BETA_TOKEN_REQUIRED without details and trims padded codes", () => {
    const withoutDetails = remoteDomainError(
      402,
      { code: "BETA_TOKEN_REQUIRED", retryable: true },
      "FALLBACK",
    );
    expect(withoutDetails.code).toBe("BETA_TOKEN_REQUIRED");
    expect(withoutDetails.retryable).toBe(false);
    expect(withoutDetails.envelope).toEqual({ retryable: true });
    expect(publicErrorFields(withoutDetails)).toEqual({
      message: "BETA_TOKEN_REQUIRED",
      retryable: true,
    });
    const unflagged = remoteDomainError(
      404,
      { code: "NOT_FOUND" },
      "REMOTE_ERROR",
    );
    expect(unflagged.envelope).toBeUndefined();

    const padded = remoteDomainError(
      402,
      { code: "  BETA_TOKEN_REQUIRED  ", retryable: true, details: { shortfall: 10 } },
      "FALLBACK",
    );
    expect(padded.code).toBe("BETA_TOKEN_REQUIRED");
    expect(padded.retryable).toBe(false);

    const nonPlainDetails = remoteDomainError(
      502,
      { code: "UPSTREAM_FAIL", retryable: true, details: new Date("2026-12-01T00:00:00Z") },
      "FALLBACK",
    );
    expect(nonPlainDetails.envelope).toBeUndefined();
    expect(nonPlainDetails.retryable).toBe(true);
  });

  it("canonical matches JSON.stringify for boxed primitives and throws TypeError on cyclic toJSON wrappers", () => {
    expect(canonical(new Number(42))).toBe("42");
    expect(canonical(new Number(NaN))).toBe("null");
    expect(canonical(new Boolean(true))).toBe("true");
    expect(canonical(new Boolean(false))).toBe("false");
    expect(canonical(new String("hi"))).toBe('"hi"');
    expect(hash({ n: new Number(42) })).toBe(hash({ n: 42 }));

    const cyclicToJson: Record<string, unknown> = {};
    cyclicToJson.toJSON = () => ({ self: cyclicToJson });
    expect(() => canonical(cyclicToJson)).toThrow(TypeError);
  });
});
