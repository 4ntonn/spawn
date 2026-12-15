import { expect, it } from "vitest";
import type { BullOrder } from "../src/external-work/bull-funded-order";
import { BullOriginalRecoverySource } from "../src/external-work/bull-original-recovery";

// A confirmed terminal marker whose transaction hash, agreement id or
// funding transaction renders as nothing names no settled agreement, so
// the original must stay eligible for reconciliation instead of being
// retired as terminal by a length-only check.
function source(order: Record<string, unknown>) {
  return new BullOriginalRecoverySource(
    { exec: () => [] } as never,
    { read: () => order as unknown as BullOrder },
    () => "source-room",
  );
}

function settled(overrides: Record<string, unknown> = {}) {
  return {
    terms: { order_id: "order-1", chain: "base" },
    status: "released",
    settlement_check: "confirmed",
    funding_tx: "funding-tx",
    lock: { transaction_hash: "funding-tx", agreement_id: "21" },
    terminal: { kind: "release", agreement_id: "21", transaction_hash: "settled-tx" },
    ...overrides,
  };
}

it("keeps a blank-rendering terminal marker eligible for reconciliation", () => {
  expect(source(settled()).lookup("order-1")).toEqual({
    orderId: "order-1",
    disposition: "terminal",
  });
  for (const blank of ["", "   ", "\u200B", "\u2800", "\u0085", "\u0007"]) {
    const blankHash = settled({
      terminal: { kind: "release", agreement_id: "21", transaction_hash: blank },
    });
    expect(source(blankHash).lookup("order-1")).toEqual({
      orderId: "order-1",
      roomId: "source-room",
      disposition: "eligible",
    });
    const blankAgreement = settled({
      lock: { transaction_hash: "funding-tx", agreement_id: blank },
      terminal: { kind: "release", agreement_id: blank, transaction_hash: "settled-tx" },
    });
    expect(source(blankAgreement).lookup("order-1")).toEqual({
      orderId: "order-1",
      roomId: "source-room",
      disposition: "eligible",
    });
    const blankFunding = settled({
      funding_tx: blank,
      lock: { transaction_hash: blank, agreement_id: "21" },
    });
    expect(source(blankFunding).lookup("order-1").disposition).not.toBe("terminal");
  }
});
