import { describe, expect, it } from "vitest";
import {
  hostCommand,
  microUsd,
  policyInput,
  purchaseInput,
  refundInput,
  reserveInput,
  settleInput,
} from "../src/compute-credit-contracts";

const HASH = `sha256:${"a".repeat(64)}`;

const validRefund = {
  action: "lock_refund" as const,
  refund_id: "r1",
  lot_id: "l1",
  amount_micro_usd: "100",
};

const validPurchase = {
  action: "purchase" as const,
  lot_id: "lot1",
  terms_hash: HASH,
  proof: {
    source_namespace: "stripe",
    source_event_id: "evt1",
    evidence_hash: HASH,
    amount_micro_usd: "100",
    status: "processor_settled" as const,
  },
};

const validReserve = {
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

describe("compute-credit-contracts positive microUsd validation", () => {
  it("accepts valid positive microUsd strings and rejects zero", () => {
    expect(microUsd.safeParse("0").success).toBe(true);
    expect(refundInput.safeParse(validRefund).success).toBe(true);
    expect(purchaseInput.safeParse(validPurchase).success).toBe(true);
    expect(reserveInput.safeParse(validReserve).success).toBe(true);

    expect(
      refundInput.safeParse({ ...validRefund, amount_micro_usd: "0" }).success,
    ).toBe(false);
    expect(
      purchaseInput.safeParse({
        ...validPurchase,
        proof: { ...validPurchase.proof, amount_micro_usd: "0" },
      }).success,
    ).toBe(false);
    expect(
      reserveInput.safeParse({ ...validReserve, charge_max_micro_usd: "0" })
        .success,
    ).toBe(false);
  });

  it("returns safeParse failure without throwing SyntaxError on malformed positive microUsd strings", () => {
    for (const bad of ["abc", "", "-1", "1.5", "01", "1e5", "1".repeat(31)]) {
      expect(
        refundInput.safeParse({ ...validRefund, amount_micro_usd: bad })
          .success,
        `refundInput(${bad})`,
      ).toBe(false);

      expect(
        purchaseInput.safeParse({
          ...validPurchase,
          proof: { ...validPurchase.proof, amount_micro_usd: bad },
        }).success,
        `purchaseInput(${bad})`,
      ).toBe(false);

      expect(
        reserveInput.safeParse({ ...validReserve, charge_max_micro_usd: bad })
          .success,
        `reserveInput.charge_max_micro_usd(${bad})`,
      ).toBe(false);

      expect(
        reserveInput.safeParse({ ...validReserve, run_limit_micro_usd: bad })
          .success,
        `reserveInput.run_limit_micro_usd(${bad})`,
      ).toBe(false);
    }
  });

  it("rejects duplicate source_lot_ids and finish_by preceding dispatch_by in reserveInput", () => {
    expect(
      reserveInput.safeParse({
        ...validReserve,
        source_lot_ids: ["lot1", "lot1"],
      }).success,
    ).toBe(false);
    expect(
      reserveInput.safeParse({
        ...validReserve,
        dispatch_by: 3000,
        finish_by: 2000,
      }).success,
    ).toBe(false);
    expect(
      reserveInput.safeParse({
        ...validReserve,
        dispatch_by: 2000,
        finish_by: 2000,
      }).success,
    ).toBe(true);
  });

  it("enforces charge attribution sum conservation in settleInput", () => {
    const validSettle = {
      action: "settle" as const,
      reservation_id: "res1",
      receipt_id: "rcpt1",
      effect_id: "eff1",
      evidence_hash: HASH,
      charge_micro_usd: "100",
      actual_cost_micro_usd: "75",
      provider_charge_micro_usd: "70",
      platform_fee_micro_usd: "15",
      room_fee_micro_usd: "10",
      tax_micro_usd: "5",
    };
    expect(settleInput.safeParse(validSettle).success).toBe(true);
    expect(hostCommand.safeParse(validSettle).success).toBe(true);
    expect(
      settleInput.safeParse({ ...validSettle, tax_micro_usd: "6" }).success,
    ).toBe(false);
    expect(
      settleInput.safeParse({ ...validSettle, charge_micro_usd: "99" }).success,
    ).toBe(false);
    expect(
      settleInput.safeParse({ ...validSettle, charge_micro_usd: "101" })
        .success,
    ).toBe(false);
    expect(
      hostCommand.safeParse({ ...validSettle, charge_micro_usd: "101" })
        .success,
    ).toBe(false);
  });

  it("rejects a settleInput whose actual cost exceeds the charge", () => {
    const validSettle = {
      action: "settle" as const,
      reservation_id: "res1",
      receipt_id: "rcpt1",
      effect_id: "eff1",
      evidence_hash: HASH,
      charge_micro_usd: "100",
      actual_cost_micro_usd: "75",
      provider_charge_micro_usd: "70",
      platform_fee_micro_usd: "15",
      room_fee_micro_usd: "10",
      tax_micro_usd: "5",
    };
    expect(settleInput.safeParse(validSettle).success).toBe(true);
    expect(
      settleInput.safeParse({ ...validSettle, actual_cost_micro_usd: "100" })
        .success,
    ).toBe(true);
    expect(
      settleInput.safeParse({ ...validSettle, actual_cost_micro_usd: "101" })
        .success,
    ).toBe(false);
    expect(
      settleInput.safeParse({
        ...validSettle,
        actual_cost_micro_usd: "1000000",
      }).success,
    ).toBe(false);
    expect(
      hostCommand.safeParse({
        ...validSettle,
        actual_cost_micro_usd: "101",
      }).success,
    ).toBe(false);
  });

  it("returns safeParse failure without throwing on malformed settleInput amounts", () => {
    const validSettle = {
      action: "settle" as const,
      reservation_id: "res1",
      receipt_id: "rcpt1",
      effect_id: "eff1",
      evidence_hash: HASH,
      charge_micro_usd: "100",
      actual_cost_micro_usd: "75",
      provider_charge_micro_usd: "70",
      platform_fee_micro_usd: "15",
      room_fee_micro_usd: "10",
      tax_micro_usd: "5",
    };
    for (const bad of [
      { ...validSettle, charge_micro_usd: "abc" },
      { ...validSettle, tax_micro_usd: "1.5" },
      { ...validSettle, provider_charge_micro_usd: "-1" },
      { ...validSettle, charge_micro_usd: 100 as unknown as string },
    ]) {
      expect(() => settleInput.safeParse(bad)).not.toThrow();
      expect(settleInput.safeParse(bad).success).toBe(false);
      expect(() => hostCommand.safeParse(bad)).not.toThrow();
      expect(hostCommand.safeParse(bad).success).toBe(false);
    }
  });

  it("rejects policyInput when max_reservation_micro_usd exceeds global_limit_micro_usd", () => {
    const validPolicy = {
      action: "policy" as const,
      expected_revision: 0,
      global_limit_micro_usd: "1000",
      max_reservation_micro_usd: "500",
      max_open_reservations_per_owner: 4,
      expires_at: 1_000_000,
      max_dispatch_delay_ms: 60_000,
      max_execution_ms: 300_000,
      revoked: false,
      policy_evidence_hash: HASH,
    };
    expect(policyInput.safeParse(validPolicy).success).toBe(true);
    expect(
      policyInput.safeParse({
        ...validPolicy,
        max_reservation_micro_usd: "1000",
      }).success,
    ).toBe(true);
    expect(
      policyInput.safeParse({
        ...validPolicy,
        max_reservation_micro_usd: "1001",
      }).success,
    ).toBe(false);
    expect(
      hostCommand.safeParse({
        ...validPolicy,
        max_reservation_micro_usd: "1001",
      }).success,
    ).toBe(false);
    expect(() =>
      policyInput.safeParse({
        ...validPolicy,
        global_limit_micro_usd: "not-a-number",
      }),
    ).not.toThrow();
  });
});
