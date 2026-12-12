import { describe, expect, it } from "vitest";
import { model } from "../../src/api/schemas";

function makeModel(
  available: boolean | undefined,
  unavailable_reason: string | null | undefined,
) {
  return {
    route_id: "route-1",
    provider: "openrouter",
    model: "test-model",
    purpose: "generation" as const,
    enabled: true,
    input_token_limit: 8192,
    output_token_limit: 4096,
    pricing_version: "v1",
    ...(available !== undefined ? { available } : {}),
    ...(unavailable_reason !== undefined ? { unavailable_reason } : {}),
    input_micro_usd_per_token: "1",
    output_micro_usd_per_token: "2",
  };
}

describe("model orphan unavailable_reason consistency", () => {
  it("accepts omitted available when unavailable_reason is absent or null", () => {
    expect(model.safeParse(makeModel(undefined, undefined)).success).toBe(true);
    expect(model.safeParse(makeModel(undefined, null)).success).toBe(true);
    expect(model.safeParse(makeModel(false, "PROVIDER_OFFLINE")).success).toBe(
      true,
    );
  });

  it("rejects an unavailable model with no unavailable_reason", () => {
    for (const reason of [null, undefined, "  "] as const) {
      const parsed = model.safeParse(makeModel(false, reason));
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["unavailable_reason"],
              message: "Unavailable model must include an unavailable_reason",
            }),
          ]),
        );
      }
    }
    expect(model.safeParse(makeModel(false, "PROVIDER_OFFLINE")).success).toBe(true);
    expect(model.safeParse(makeModel(true, null)).success).toBe(true);
  });

  it("rejects an orphan unavailable_reason when available is omitted", () => {
    const parsed = model.safeParse(makeModel(undefined, "PROVIDER_OFFLINE"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["unavailable_reason"],
            message: "unavailable_reason requires available to be specified",
          }),
        ]),
      );
    }
  });
});
