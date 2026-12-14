import { describe, expect, it } from "vitest";
import { model } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];

function makeModel(overrides: Record<string, unknown> = {}) {
  return {
    route_id: "route-1",
    provider: "openrouter",
    model: "test-model",
    purpose: "generation" as const,
    enabled: true,
    available: true,
    unavailable_reason: null,
    input_token_limit: 8192,
    output_token_limit: 4096,
    pricing_version: "v1",
    input_micro_usd_per_token: "0",
    output_micro_usd_per_token: "0",
    ...overrides,
  };
}

describe("blank-rendering model provider/model", () => {
  it("rejects provider and model values that render as nothing", () => {
    for (const field of ["provider", "model"] as const) {
      for (const value of blanks) {
        const parsed = model.safeParse(makeModel({ [field]: value }));
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `model.${field} must contain visible text`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("accepts real provider and model names", () => {
    expect(model.safeParse(makeModel()).success).toBe(true);
    expect(
      model.safeParse(makeModel({ provider: "a b", model: "x/y:z" })).success,
    ).toBe(true);
  });
  it("retains invalid configuration as an unavailable diagnostic route", () => {
    const incomplete = { route_id: "route-bad", provider: "\u200b", model: "\u2800",
      purpose: "generation", enabled: true, input_token_limit: 1, output_token_limit: 1,
      pricing_version: "", available: false, unavailable_reason: "MODEL_ROUTE_REQUIRED",
      input_micro_usd_per_token: "1", output_micro_usd_per_token: null };
    expect(model.parse(incomplete).provider).toBe("\u200b");
    expect(model.parse(incomplete).pricing_version).toBe("");
  });

});
