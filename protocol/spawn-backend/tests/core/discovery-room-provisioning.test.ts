import { describe, expect, it } from "vitest";
import { discoveryRoute } from "../../src/core/discovery-room-provisioning";

const route = (route_id: string, priced: boolean) => ({
  route_id,
  provider: "openrouter",
  transport: "gateway",
  purpose: "generation",
  enabled: true,
  configured: true,
  available: true,
  pricing_version: priced ? "v1" : null,
  input_micro_usd_per_token: priced ? "1" : null,
  output_micro_usd_per_token: priced ? "2" : null,
});

describe("discoveryRoute pricing", () => {
  it("skips an unpriced route ahead of a priced one", () => {
    const store = { routes: [route("unpriced", false), route("priced", true)] };
    expect(discoveryRoute(store as never)?.route_id).toBe("priced");
  });
  it("returns undefined when every matching route is unpriced", () => {
    const store = { routes: [route("unpriced", false)] };
    expect(discoveryRoute(store as never)).toBeUndefined();
  });
  it("still returns a priced route", () => {
    const store = { routes: [route("priced", true)] };
    expect(discoveryRoute(store as never)?.route_id).toBe("priced");
  });
});
