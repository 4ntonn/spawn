import { describe, expect, it } from "vitest";
import { modelUsable } from "../../src/features/agents/validation";
import type { ModelRoute } from "../../src/api/types";

const route = (over: Partial<ModelRoute> = {}): ModelRoute => ({
  route_id: "route-1",
  provider: "provider",
  model: "model",
  purpose: "generation",
  enabled: true,
  authorized: true,
  input_token_limit: 8192,
  output_token_limit: 1024,
  pricing_version: "v1",
  configured: true,
  available: true,
  input_micro_usd_per_token: "0.5",
  output_micro_usd_per_token: "1.5",
  ...over,
});

describe("modelUsable pricing", () => {
  it("accepts a priced generation route", () => {
    expect(modelUsable(route())).toBe(true);
    expect(modelUsable(route({ input_micro_usd_per_token: "0", output_micro_usd_per_token: "0" }))).toBe(true);
  });

  it("refuses a route whose prices are not decimal amounts", () => {
    for (const price of ["", " ", "free", "-1", "1e3", ".5", "1."]) {
      expect(modelUsable(route({ input_micro_usd_per_token: price }))).toBe(false);
      expect(modelUsable(route({ output_micro_usd_per_token: price }))).toBe(false);
    }
  });

  it("refuses a route whose pricing version renders blank", () => {
    for (const pricing_version of ["", " ", "\u2800", "\u200b"]) {
      expect(modelUsable(route({ pricing_version }))).toBe(false);
    }
  });
});
