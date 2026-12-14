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
    input_micro_usd_per_token: null,
    output_micro_usd_per_token: null,
    ...overrides,
  };
}

describe("blank-rendering model route_id/pricing_version/supported_output_schema", () => {
  it("rejects values that render as nothing", () => {
    for (const field of [
      "route_id",
      "pricing_version",
      "supported_output_schema",
    ] as const) {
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

  it("accepts real values, null pricing_version, and omitted schema", () => {
    expect(model.safeParse(makeModel()).success).toBe(true);
    expect(model.safeParse(makeModel({ pricing_version: null })).success).toBe(
      true,
    );
    expect(
      model.safeParse(
        makeModel({
          route_id: "route 1",
          pricing_version: "2026-12/v2",
          supported_output_schema: "json-schema:draft-07",
        }),
      ).success,
    ).toBe(true);
  });
});
