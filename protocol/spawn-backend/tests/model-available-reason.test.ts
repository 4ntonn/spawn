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
    available,
    unavailable_reason,
    input_micro_usd_per_token: "1",
    output_micro_usd_per_token: "2",
  };
}

describe("model available/unavailable_reason consistency", () => {
  it("accepts available models without an unavailable_reason and unavailable models with a reason", () => {
    expect(model.safeParse(makeModel(true, null)).success).toBe(true);
    expect(model.safeParse(makeModel(true, undefined)).success).toBe(true);
    expect(model.safeParse(makeModel(false, "PROVIDER_OFFLINE")).success).toBe(
      true,
    );
  });

  it("rejects available models that specify a non-null unavailable_reason", () => {
    const parsed = model.safeParse(makeModel(true, "PROVIDER_OFFLINE"));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["unavailable_reason"],
            message: "Available model must not include an unavailable_reason",
          }),
        ]),
      );
    }
  });
});
