import { Transaction } from "ethers/transaction";
import { z } from "zod";
import { assert, DomainError, hash } from "../common";
import { baseBullQuantity as quantity, baseBullTransaction, type BullBaseRpc } from "./bull-base-funding";
import type { BullBuyerWalletRequest } from "./bull-base-buyer-wallet";
import type { BullBaseAttestationRequest } from "./bull-base-attestation";
import type { BullBaseSettlementRequest } from "./bull-base-settlement-signed";
import type { BullBaseCreditRequest } from "./bull-base-credit-wallet";

type Request = BullBuyerWalletRequest | BullBaseAttestationRequest | BullBaseSettlementRequest | BullBaseCreditRequest;
/** Trusted host input from the existing validated wallet journal, never a client or webhook claim. */
export type BaseBullOriginalWalletEntry = { request: Request; transaction_hash: string | null };
export type BaseBullRevertSource = {
  /** Host-qualified, separately administered node identity; distinct labels alone are insufficient. */
  id: string;
  /** Operator-selected, bounded, read-only transport. */
  rpc: BullBaseRpc;
};
const digest = z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).toLowerCase();
const receiptSchema = z.object({
  transactionHash: digest, blockHash: digest, blockNumber: quantity, transactionIndex: quantity,
  from: address, to: address, type: quantity, status: z.literal("0x0"),
  logs: z.tuple([]), gasUsed: quantity, effectiveGasPrice: quantity, l1Fee: quantity.optional(),
});
const header = z.object({ hash: digest, number: quantity });
const blockSchema = header.extend({ baseFeePerGas: quantity, transactions: z.array(digest).max(100_000) });
const transaction = baseBullTransaction.extend({
  blockNumber: quantity, transactionIndex: quantity, chainId: quantity, type: quantity,
  nonce: quantity, gas: quantity, maxFeePerGas: quantity, maxPriorityFeePerGas: quantity,
  accessList: z.tuple([]), r: digest, s: digest, v: quantity.optional(), yParity: quantity.optional(),
});
const wei = z.string().regex(/^(0|[1-9]\d{0,77})$/).transform(v => BigInt(v)).refine(n => n < (1n << 256n));
const ref = z.string().regex(/^sha256:[0-9a-f]{64}$/);
function check(ok: unknown, code = "BULL_BASE_ORIGINAL_REVERT_MISMATCH"): asserts ok { assert(ok, code, 409); }
const q = (value: bigint) => "0x" + value.toString(16);
const oracle = "0x420000000000000000000000000000000000000f";
const operatorSelector = "0x275aedd2"; // getOperatorFee(uint256)
const min = (a: bigint, b: bigint) => a < b ? a : b;

function pin(original: BaseBullOriginalWalletEntry) {
  try {
    const { request_id, ...request } = original.request;
    check(ref.safeParse(request_id).success && hash(request) === request_id &&
      ref.safeParse(request.order_digest).success && typeof request.order_id === "string" &&
      request.order_id.length > 0 && request.order_id.length <= 160);
    const transactionHash = digest.parse(original.transaction_hash);
    const sender = address.parse(request.sender);
    check(sender === request.sender && sender !== "0x" + "0".repeat(40) &&
      typeof request.unsigned_transaction === "string" && request.unsigned_transaction.length <= 4098);
    const tx = Transaction.from(request.unsigned_transaction);
    check(!tx.isSigned() && tx.type === 2 && tx.chainId === 8453n && tx.to && tx.accessList?.length === 0 &&
      tx.unsignedSerialized === request.unsigned_transaction && tx.maxFeePerGas !== null &&
      tx.maxPriorityFeePerGas !== null && tx.maxFeePerGas > 0n && tx.maxPriorityFeePerGas <= tx.maxFeePerGas &&
      Number.isSafeInteger(tx.nonce) && tx.nonce >= 0 && tx.gasLimit >= 21000n);
    const additional = wei.parse(request.additional_fee_bound_wei);
    const bound = tx.gasLimit * tx.maxFeePerGas + additional;
    check(bound <= wei.parse(request.max_gas_cost_wei));
    return { requestId: request_id, orderId: request.order_id, orderDigest: request.order_digest,
      transactionHash, sender, tx, bound, additional };
  } catch { throw new DomainError("BULL_ORIGINAL_WALLET_REQUEST_REQUIRED", 409); }
}

async function observe(source: BaseBullRevertSource, original: ReturnType<typeof pin>) {
  const rpc = source.rpc;
  if (quantity.parse(await rpc("eth_chainId", [])) !== 8453n) return null;
  const raw = await rpc("eth_getTransactionReceipt", [original.transactionHash]);
  if (raw === null) return null;
  const receipt = receiptSchema.parse(raw);
  const finalized = header.parse(await rpc("eth_getBlockByNumber", ["finalized", false]));
  if (receipt.blockNumber > finalized.number) return null;
  const block = blockSchema.parse(await rpc("eth_getBlockByNumber", [q(receipt.blockNumber), false]));
  if (block.number !== receipt.blockNumber || block.hash !== receipt.blockHash ||
    (block.number === finalized.number && block.hash !== finalized.hash)) return null;
  const index = receipt.transactionIndex, tx = original.tx;
  check(index < BigInt(block.transactions.length) && block.transactions[Number(index)] === original.transactionHash &&
    block.transactions.filter(value => value === original.transactionHash).length === 1 &&
    receipt.transactionHash === original.transactionHash && receipt.type === 2n &&
    receipt.from === original.sender && receipt.to === tx.to!.toLowerCase());
  const mined = transaction.parse(await rpc("eth_getTransactionByHash", [original.transactionHash]));
  check(mined.hash === original.transactionHash && mined.blockHash === block.hash && mined.blockNumber === block.number &&
    mined.transactionIndex === index && mined.from === original.sender && mined.to === receipt.to &&
    mined.chainId === 8453n && mined.type === 2n && mined.nonce === BigInt(tx.nonce) && mined.input === tx.data &&
    mined.value === tx.value && mined.gas === tx.gasLimit && mined.maxFeePerGas === tx.maxFeePerGas &&
    mined.maxPriorityFeePerGas === tx.maxPriorityFeePerGas);
  const parity = mined.yParity ?? mined.v;
  check((parity === 0n || parity === 1n) &&
    (mined.v === undefined || mined.v === parity) && (mined.yParity === undefined || mined.yParity === parity));
  const signed = Transaction.from({ ...tx.toJSON(),
    signature: { r: mined.r, s: mined.s, yParity: Number(parity) as 0 | 1 } });
  check(signed.isSigned() && signed.hash === original.transactionHash &&
    signed.from?.toLowerCase() === original.sender && signed.unsignedSerialized === tx.unsignedSerialized);
  check(receipt.gasUsed >= 21000n && receipt.gasUsed <= tx.gasLimit &&
    block.baseFeePerGas <= tx.maxFeePerGas! &&
    receipt.effectiveGasPrice === min(tx.maxFeePerGas!, block.baseFeePerGas + tx.maxPriorityFeePerGas!));
  // Historical oracle output is an observation, NOT a guarantee of the exact
  // transaction-position debit or a hard inclusion-time cap.
  let operatorFee: bigint | null = null;
  try {
    const value = await rpc("eth_call", [{ to: oracle, data: operatorSelector + receipt.gasUsed.toString(16).padStart(64, "0") },
      { blockHash: block.hash, requireCanonical: true }]);
    if (typeof value === "string" && /^0x[0-9a-fA-F]{64}$/.test(value)) operatorFee = BigInt(value);
  } catch { /* Unknown, never zero by default. */ }
  const again = header.parse(await rpc("eth_getBlockByNumber", [q(block.number), false]));
  const finalAgain = header.parse(await rpc("eth_getBlockByNumber", ["finalized", false]));
  const pinnedFinal = header.parse(await rpc("eth_getBlockByNumber", [q(finalized.number), false]));
  check(again.hash === block.hash && again.number === block.number &&
    finalAgain.number >= finalized.number && pinnedFinal.number === finalized.number && pinnedFinal.hash === finalized.hash &&
    (finalAgain.number !== finalized.number || finalAgain.hash === finalized.hash));
  return {
    block_hash: block.hash, block_number: block.number.toString(), transaction_index: index.toString(),
    gas_used: receipt.gasUsed.toString(), effective_gas_price_wei: receipt.effectiveGasPrice.toString(),
    execution_fee_wei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
    l1_fee_wei: receipt.l1Fee?.toString() ?? null,
    operator_fee_observed_wei: operatorFee?.toString() ?? null,
  };
}

/** Exact-original failed EVM call evidence, not order-wide no-effect proof.
 * Never release a hold, reuse a nonce, authorize a replacement or submit.
 * A missing, successful, inconsistent or pruned receipt remains unresolved. */
export async function observeBaseBullOriginalRevert(original: BaseBullOriginalWalletEntry,
  sources: readonly [BaseBullRevertSource, BaseBullRevertSource]) {
  const pinned = pin(original);
  if (sources.length !== 2 || sources[0].rpc === sources[1].rpc || sources[0].id === sources[1].id ||
    !sources.every(source => typeof source.id === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(source.id)))
    throw new DomainError("BULL_INDEPENDENT_REVERT_SOURCES_REQUIRED", 409);
  const selected = sources.map(source => ({ id: source.id, rpc: source.rpc }));
  const results = await Promise.all(selected.map(async source => {
    try { return await observe(source, pinned); } catch { return null; }
  }));
  const [a, b] = results;
  if (!a || !b || hash(a) !== hash(b)) return null;
  const receiptFees = BigInt(a.execution_fee_wei) + BigInt(a.l1_fee_wei ?? "0");
  const additional = BigInt(a.l1_fee_wei ?? "0") + BigInt(a.operator_fee_observed_wei ?? "0");
  const complete = a.l1_fee_wei !== null && a.operator_fee_observed_wei !== null;
  const body = {
    schema: "spawn.bull-base-original-revert-witness.v1" as const,
    scope: "exact_transaction_call_reverted" as const, chain_id: 8453 as const,
    order_id: pinned.orderId, order_digest: pinned.orderDigest, request_id: pinned.requestId,
    transaction_hash: pinned.transactionHash, sender: pinned.sender, nonce: pinned.tx.nonce,
    source_ids: selected.map(source => source.id).sort(), ...a,
    // Only receipt-reported components form the lower bound. Historical
    // end-of-block oracle values may differ from the exact debit.
    receipt_fee_lower_bound_wei: receiptFees.toString(),
    observed_fee_total_wei: complete ? (receiptFees + BigInt(a.operator_fee_observed_wei!)).toString() : null,
    fee_observation: complete ? "receipt_and_historical_oracle" as const : "incomplete" as const,
    reserved_fee_bound_wei: pinned.bound.toString(), additional_fee_bound_wei: pinned.additional.toString(),
    observed_fee_bound_exceeded: receiptFees + BigInt(a.operator_fee_observed_wei ?? "0") > pinned.bound ||
      additional > pinned.additional,
    nonce_consumed: true as const, reservation_disposition: "retain" as const,
    replacement_authorized: false as const,
  };
  return { ...body, evidence_digest: hash(body) };
}
