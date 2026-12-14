import { describe, expect, it } from "vitest";
import {
  diagnosticCodes,
  diagnosticSchema,
  initialDiagnostic,
  modelSettlementSchema,
  projectActionIssues,
  projectContentFormat,
  projectJsonParseError,
  responseFinishReasons,
} from "../src/model-diagnostics";

function parseError(source: string): unknown {
  try {
    JSON.parse(source);
    throw new Error("expected JSON.parse failure");
  } catch (error) {
    return error;
  }
}

describe("model diagnostics projection", () => {
  it("keeps the diagnostic code and finish-reason vocabularies frozen", () => {
    expect(Object.isFrozen(diagnosticCodes)).toBe(true);
    expect(Object.isFrozen(responseFinishReasons)).toBe(true);
    expect(() =>
      (diagnosticCodes as unknown as string[]).push("FORGED_CODE"),
    ).toThrow(TypeError);
    expect(() =>
      (responseFinishReasons as unknown as string[]).push("forged"),
    ).toThrow(TypeError);
    expect(diagnosticCodes).not.toContain("FORGED_CODE");
    expect(responseFinishReasons).not.toContain("forged");
  });

  it("classifies V8 truncated JSON errors at EOF as unexpected_end", () => {
    for (const truncated of ['{"a":1', "[1,2", '{"a"', '{"a":"hi', '{"a":']) {
      const projected = projectJsonParseError(parseError(truncated), truncated.length, truncated);
      expect(projected.category).toBe("unexpected_end");
      expect(projected.offset_utf16).toBe(truncated.length);
      expect(() => diagnosticSchema.parse({ ...initialDiagnostic(), output_json_error: projected })).not.toThrow();
    }
  });

  it("classifies a number cut off at EOF as unexpected_end, like a cut-off property", () => {
    for (const truncated of ['{"score":1.', '{"score":-', '{"score":1e', '{"score":1e+', "[0."]) {
      const projected = projectJsonParseError(parseError(truncated), truncated.length, truncated);
      expect(projected).toEqual({ category: "unexpected_end", offset_utf16: truncated.length });
      expect(() => diagnosticSchema.parse({ ...initialDiagnostic(), output_json_error: projected })).not.toThrow();
    }
    // The same number errors before the end of the source stay syntax errors.
    for (const malformed of ['{"score":1.x}', '{"score":-x}', '{"score":1ex}']) {
      const projected = projectJsonParseError(parseError(malformed), malformed.length, malformed);
      expect(projected.category).toBe("syntax");
      expect(projected.offset_utf16).toBeLessThan(malformed.length);
    }
  });

  it("bounds offset_utf16 against source length and normalizes negative zero", () => {
    const trailing = '{"a":1}{"a":1}';
    const valid = projectJsonParseError(parseError(trailing), trailing.length, trailing);
    expect(valid).toMatchObject({
      category: "trailing_content",
      offset_utf16: 7,
      prefix_valid: true,
      suffix_valid: true,
      prefix_kind: "object",
      suffix_kind: "object",
      identical_json_values: true,
    });

    // Oversized sourceLength must not allow an out-of-range offset when source is shorter.
    const spoofed = new SyntaxError("Unexpected non-whitespace character after JSON at position 50");
    const bounded = projectJsonParseError(spoofed, 100, '{"a":1}');
    expect(bounded.offset_utf16).toBeNull();
    expect(bounded.prefix_valid).toBeUndefined();

    // Negative zero sourceLength must normalize to +0 in offset_utf16.
    const eof = projectJsonParseError(new SyntaxError("Unexpected end of JSON input"), -0, "");
    expect(Object.is(eof.offset_utf16, 0)).toBe(true);
  });

  it("recognizes case-insensitive and trailing-space JSON code fences", () => {
    expect(projectContentFormat("```JSON\n{\"ok\":true}\n```").response_content_wrapper).toBe("fenced_json");
    expect(projectContentFormat("```json   \n{\"ok\":true}\n```").response_content_wrapper).toBe("fenced_json");
    expect(projectContentFormat("```text\nhello\n```").response_content_wrapper).toBe("other");
  });

  it("normalizes -0 numeric issue path segments to 0", () => {
    const projected = projectActionIssues([
      { code: "invalid_type", path: ["steps", -0, "brief"], message: "bad" } as never,
    ]);
    expect(Object.is(projected[0].path[1], 0)).toBe(true);
  });

  it("refuses a gateway response observed without invoking the gateway", () => {
    const initial = initialDiagnostic();
    expect(initial.gateway_invoked).toBe(false);
    expect(
      diagnosticSchema.safeParse({ ...initial, gateway_response_observed: true }).success,
    ).toBe(false);
    expect(
      diagnosticSchema.safeParse({
        ...initial, gateway_invoked: true, gateway_response_observed: true,
      }).success,
    ).toBe(true);
    expect(diagnosticSchema.safeParse(initialDiagnostic(true)).success).toBe(true);
    // The legacy spelling of the same contradiction: invoked unknown (null)
    // yet a gateway response was observed.
    expect(
      diagnosticSchema.safeParse({
        ...initialDiagnostic(true), gateway_response_observed: true,
      }).success,
    ).toBe(false);
  });

  it("rejects whitespace-only provider_model and pricing_version in modelSettlementSchema", () => {
    const valid = {
      provider_model: "openai/gpt-5",
      input_tokens: 120,
      output_tokens: 40,
      settled_micro_usd: "500",
      pricing_version: "2026-12-01",
    };
    expect(modelSettlementSchema.safeParse(valid).success).toBe(true);
    expect(
      modelSettlementSchema.safeParse({ ...valid, provider_model: "   \t " })
        .success,
    ).toBe(false);
    expect(
      modelSettlementSchema.safeParse({ ...valid, pricing_version: " \n " })
        .success,
    ).toBe(false);
    expect(
      modelSettlementSchema.safeParse({
        ...valid,
        provider_model: " openai/gpt-5",
      }).success,
    ).toBe(false);
    expect(
      modelSettlementSchema.safeParse({
        ...valid,
        pricing_version: "2026-12-01 ",
      }).success,
    ).toBe(false);
  });

  it("rejects blank-rendering-only provider_model and pricing_version in modelSettlementSchema", () => {
    const valid = {
      provider_model: "openai/gpt-5",
      input_tokens: 120,
      output_tokens: 40,
      settled_micro_usd: "500",
      pricing_version: "2026-12-01",
    };
    // None of these is whitespace trim() removes, so each survived the
    // whitespace-only guard while rendering as an empty identity.
    for (const blank of ["\u200d", "\u200c", "\u2800\u0085", "\u115f", "\u3164", "\u00ad"]) {
      expect(
        modelSettlementSchema.safeParse({ ...valid, provider_model: blank })
          .success,
      ).toBe(false);
      expect(
        modelSettlementSchema.safeParse({ ...valid, pricing_version: blank })
          .success,
      ).toBe(false);
    }
    // Visible script shaping inside a name is not blank.
    expect(
      modelSettlementSchema.safeParse({
        ...valid,
        provider_model: "model\u200cname",
      }).success,
    ).toBe(true);
  });
});
