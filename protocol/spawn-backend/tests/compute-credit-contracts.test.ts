import { describe, expect, it } from "vitest";
import {
  microUsd,
  purchaseInput,
  refundInput,
  reserveInput,
} from "../src/compute-credit-contracts";

const HASH = `sha256:${"a".repeat(64)}`;

describe("compute-credit-contracts positive microUsd validation", () => {
  it("accepts valid positive microUsd strings and rejects zero", () => {
    expect(microUsd.safeParse("0").success).toBe(true);
    expect(
      refundInput.safeParse({
        action: "lock_refund",
        refund_id: "r1",
        lot_id: "l1",
        amount_micro_usd: "100",
      }).success,
    ).toBe(true);
    expect(
      refundInput.safeParse({
        action: "lock_refund",
        refund_id: "r1",
        lot_id: "l1",
        amount_micro_usd: "0",
      }).success,
    ).toBe(false);
  });

  it("returns safeParse failure without throwing SyntaxError on malformed amount_micro_usd strings", () => {
    for (const bad of ["abc", "", "-1", "1.5", "01", "1e5", "1".repeat(31)]) {
      const refund = refundInput.safeParse({
        action: "lock_refund",
        refund_id: "r1",
        lot_id: "l1",
        amount_micro_usd: bad,
      });
      expect(refund.success, `refundInput(${bad})`).toBe(false);

      const reserve = reserveInput.safeParse({
        action: "reserve",
        reservation_id: "res1",
        room_id: "room1",
        provider_id: "prov1",
        amount_micro_usd: bad,
        expires_at: 1000,
        policy_evidence_hash: HASH,
        quote_evidence_hash: HASH,
      });
      expect(reserve.success, `reserveInput(${bad})`).toBe(false);

      const purchase = purchaseInput.safeParse({
        action: "purchase",
        lot_id: "lot1",
        terms_hash: HASH,
        proof: {
          source_namespace: "stripe",
          source_event_id: "evt1",
          evidence_hash: HASH,
          amount_micro_usd: bad,
          status: "processor_settled",
        },
      });
      expect(purchase.success, `purchaseInput(${bad})`).toBe(false);
    }
  });
});
