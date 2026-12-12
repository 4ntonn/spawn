import { describe, expect, it } from "vitest";
import { model } from "../../src/api/schemas";

function makeModel(unavailable_reason: string | null) {
  return {
    route_id: "route-1",
    provider: "openrouter",
    model: "test-model",
    purpose: "generation" as const,
    enabled: true,
    input_token_limit: 8192,
    output_token_limit: 4096,
    pricing_version: "v1",
    available: false,
    unavailable_reason,
    input_micro_usd_per_token: "1",
    output_micro_usd_per_token: "2",
  };
}

describe("model unavailable_reason must be visible", () => {
  it("accepts an unavailable model with a visible reason", () => {
    expect(model.safeParse(makeModel("PROVIDER_OFFLINE")).success).toBe(true);
  });

  it.each(["\u200b", "\u2800", "\u0007", " \u200b ", "\uFFF9", "\u{13430}"])(
    "rejects a blank-rendering reason %j",
    (reason) => {
      const parsed = model.safeParse(makeModel(reason));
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
    },
  );
});
