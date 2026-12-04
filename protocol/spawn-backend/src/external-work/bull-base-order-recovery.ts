import type { SqlLike } from "../common";
import type { BullOrder } from "./bull-funded-order";
import type { BaseBullRevertSource } from "./bull-base-original-revert";

export type BullBaseRecoverySlot = "approve" | "fund" | "attest" | "settlement" | "claim";
export interface BullBaseRecoveryOriginal {
  slot: BullBaseRecoverySlot;
  state: "not_recorded" | "unsigned" | "unresolved" | "finalized_revert";
  request_id: string | null;
  transaction_hash: string | null;
  sender: string | null;
  nonce: number | null;
  retained_fee_bound_wei: string | null;
  receipt_fee_lower_bound_wei: string | null;
  l1_fee_wei: string | null;
  operator_fee_observed_wei: string | null;
  observed_fee_total_wei: string | null;
  unresolved_fee_components: string[];
  observed_fee_bound_exceeded: boolean;
  evidence_digests: string[];
}
export interface BullBaseOrderRecovery {
  schema: "spawn.bull-base-order-recovery.v1";
  order_id: string;
  order_digest: string;
  coverage: "retained_local_originals_only";
  history_complete: false;
  known_retained_fee_bound_wei: string | null;
  known_receipt_fee_lower_bound_wei: string | null;
  exact_consumed_total_wei: null;
  reservation_disposition: "retain";
  replacement_authorized: false;
  originals: BullBaseRecoveryOriginal[];
  disposition: Pick<BullOrder, "status" | "funding_tx" | "lock" | "settlement_intent" |
    "observed_settlement" | "terminal" | "deferred_credit" | "settlement_check">;
}

export class BullBaseOrderRecoveryJournal {
  constructor(_sql: SqlLike, _tx: <T>(fn: () => T) => T) {}
  read(_orderId: string): BullBaseOrderRecovery | null { throw Error("BULL_RECOVERY_NOT_IMPLEMENTED"); }
  async observe(_orderId: string, _slot: BullBaseRecoverySlot,
    _sources: readonly [BaseBullRevertSource, BaseBullRevertSource]): Promise<BullBaseOrderRecovery> {
    throw Error("BULL_RECOVERY_NOT_IMPLEMENTED");
  }
}
