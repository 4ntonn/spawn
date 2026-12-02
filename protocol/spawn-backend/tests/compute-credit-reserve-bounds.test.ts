import { describe, expect, it } from "vitest";
import { ownerCommand, reserveInput } from "../src/compute-credit-contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const valid = {
  action: "reserve" as const,
  reservation_id: "res1",
  room_id: "room1",
  room_revision: 1,
  run_id: "run1",
  run_limit_micro_usd: "500",
  policy_revision: 1,
  quote_id: "quote1",
  quote_hash: HASH,
  price_revision: "price1",
  provider_id: "prov1",
  effect_id: "eff1",
  charge_max_micro_usd: "100",
  cost_max_micro_usd: "80",
  quote_expires_at: 1000,
  dispatch_by: 2000,
  finish_by: 3000,
  source_lot_ids: ["lot1"],
};
const parses = (value: unknown) => ({
  reserve: reserveInput.safeParse(value).success,
  owner: ownerCommand.safeParse(value).success,
});

describe("reserveInput amount bounds (same as validateCommissionQuote)", () => {
  it("keeps reservations whose cost <= charge <= run limit", () => {
    expect(parses(valid)).toEqual({ reserve: true, owner: true });
    expect(parses({ ...valid, cost_max_micro_usd: "100" })).toEqual({ reserve: true, owner: true });
    expect(parses({ ...valid, charge_max_micro_usd: "500", cost_max_micro_usd: "500" })).toEqual({ reserve: true, owner: true });
  });

  it("refuses a provider cost above the charge (below-cost reservation)", () => {
    expect(parses({ ...valid, cost_max_micro_usd: "101" })).toEqual({ reserve: false, owner: false });
    expect(
      parses({ ...valid, charge_max_micro_usd: "9".repeat(29), cost_max_micro_usd: "1" + "0".repeat(29), run_limit_micro_usd: "1" + "0".repeat(29) }),
    ).toEqual({ reserve: false, owner: false });
  });

  it("refuses a charge above the run limit", () => {
    expect(parses({ ...valid, charge_max_micro_usd: "501" })).toEqual({ reserve: false, owner: false });
  });

  it("still fails malformed amounts without throwing", () => {
    for (const bad of ["abc", "", "-1", "1.5", "01", "1".repeat(31)]) {
      for (const field of ["run_limit_micro_usd", "charge_max_micro_usd", "cost_max_micro_usd"]) {
        const value = { ...valid, [field]: bad };
        expect(() => reserveInput.safeParse(value)).not.toThrow();
        expect(parses(value)).toEqual({ reserve: false, owner: false });
      }
    }
  });
});
