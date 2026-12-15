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
export type BaseBullReceiptSource = {
  /** Host-qualified, separately administered node identity; distinct labels alone are insufficient. */
  id: string;
  /** Operator-selected, bounded, read-only transport. */
  rpc: BullBaseRpc;
};
const digest = z.string().regex(/^0x[0-9a-fA-F]{64}$/).toLowerCase();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/).toLowerCase();
const receiptSchema = z.object({
  transactionHash: digest, blockHash: digest, blockNumber: quantity, transactionIndex: quantity,
  from: address, to: address, type: quantity, status: z.enum(["0x0", "0x1"]),
  logs: z.array(z.unknown()).max(100_000), gasUsed: quantity, effectiveGasPrice: quantity, l1Fee: quantity.optional(),
});
// JSON-RPC returns signature r and s as quantities, so a leading zero nibble is
// omitted. Pad to 32 bytes; the rebuilt signed hash below still binds the value.
const scalar = z.string().regex(/^0x[0-9a-fA-F]{1,64}$/).transform(v => "0x" + v.slice(2).toLowerCase().padStart(64, "0"));
const header = z.object({ hash: digest, number: quantity });
const blockSchema = header.extend({ baseFeePerGas: quantity, transactions: z.array(digest).max(100_000) });
const transaction = baseBullTransaction.extend({
  blockNumber: quantity, transactionIndex: quantity, chainId: quantity, type: quantity,
  nonce: quantity, gas: quantity, maxFeePerGas: quantity, maxPriorityFeePerGas: quantity,
  accessList: z.tuple([]), r: scalar, s: scalar, v: quantity.optional(), yParity: quantity.optional(),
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

async function observe(source: BaseBullReceiptSource, original: ReturnType<typeof pin>, onlyRevert: boolean) {
  const rpc = source.rpc;
  if (quantity.parse(await rpc("eth_chainId", [])) !== 8453n) return null;
  const raw = await rpc("eth_getTransactionReceipt", [original.transactionHash]);
  if (raw === null) return null;
  const receipt = receiptSchema.parse(raw);
  if (onlyRevert && receipt.status !== "0x0") return null;
  check(receipt.status !== "0x0" || receipt.logs.length === 0);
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
    status: receipt.status,
    block_hash: block.hash, block_number: block.number.toString(), transaction_index: index.toString(),
    gas_used: receipt.gasUsed.toString(), effective_gas_price_wei: receipt.effectiveGasPrice.toString(),
    execution_fee_wei: (receipt.gasUsed * receipt.effectiveGasPrice).toString(),
    l1_fee_wei: receipt.l1Fee?.toString() ?? null,
    operator_fee_observed_wei: operatorFee?.toString() ?? null,
  };
}

function ownDataField(target: unknown, key: PropertyKey): { ok: true; value: unknown } | { ok: false } {
  if (target === null || typeof target !== "object") return { ok: false };
  try {
    const desc = Object.getOwnPropertyDescriptor(target, key);
    if (!desc || !desc.enumerable || !("value" in desc)) return { ok: false };
    return { ok: true, value: desc.value };
  } catch {
    return { ok: false };
  }
}

function snapshotSources(
  sources: readonly [BaseBullReceiptSource, BaseBullReceiptSource],
  code: string,
): [BaseBullReceiptSource, BaseBullReceiptSource] {
  let validArray = false;
  try {
    validArray = Array.isArray(sources) && sources.length === 2;
  } catch {
    throw new DomainError(code, 409);
  }
  if (!validArray) throw new DomainError(code, 409);
  const selected: BaseBullReceiptSource[] = [];
  for (const index of [0, 1] as const) {
    const entry = ownDataField(sources, index);
    if (!entry.ok) throw new DomainError(code, 409);
    const idField = ownDataField(entry.value, "id");
    const rpcField = ownDataField(entry.value, "rpc");
    if (
      !idField.ok || !rpcField.ok ||
      typeof idField.value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(idField.value) ||
      typeof rpcField.value !== "function"
    ) throw new DomainError(code, 409);
    selected.push({ id: idField.value, rpc: rpcField.value as BullBaseRpc });
  }
  if (selected[0].rpc === selected[1].rpc || selected[0].id === selected[1].id) throw new DomainError(code, 409);
  return [selected[0], selected[1]];
}

async function observeExecution(original: BaseBullOriginalWalletEntry,
  sources: readonly [BaseBullReceiptSource, BaseBullReceiptSource], onlyRevert: boolean) {
  const pinned = pin(original);
  const selected = snapshotSources(
    sources,
    onlyRevert ? "BULL_INDEPENDENT_REVERT_SOURCES_REQUIRED" : "BULL_INDEPENDENT_RECEIPT_SOURCES_REQUIRED",
  );
  const sourceIds: [string, string] = [selected[0].id, selected[1].id];
  sourceIds.sort();
  const results = await Promise.all(selected.map(async source => {
    try { return await observe(source, pinned, onlyRevert); } catch { return null; }
  }));
  const [a, b] = results;
  if (!a || !b || hash(a) !== hash(b)) return null;
  const receiptFees = BigInt(a.execution_fee_wei) + BigInt(a.l1_fee_wei ?? "0");
  const additional = BigInt(a.l1_fee_wei ?? "0") + BigInt(a.operator_fee_observed_wei ?? "0");
  const complete = a.l1_fee_wei !== null && a.operator_fee_observed_wei !== null;
  const { status, ...receipt } = a;
  const common = {
    chain_id: 8453 as const,
    order_id: pinned.orderId, order_digest: pinned.orderDigest, request_id: pinned.requestId,
    transaction_hash: pinned.transactionHash, sender: pinned.sender, nonce: pinned.tx.nonce,
    source_ids: sourceIds, ...receipt,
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
  if (status === "0x0") {
    const body = { schema: "spawn.bull-base-original-revert-witness.v1" as const,
      scope: "exact_transaction_call_reverted" as const, ...common };
    return { outcome: "revert" as const, witness: { ...body, evidence_digest: hash(body) } };
  }
  const body = { schema: "spawn.bull-base-original-success-witness.v1" as const,
    scope: "exact_transaction_call_succeeded" as const, ...common };
  return { outcome: "success" as const, witness: { ...body, evidence_digest: hash(body) } };
}

/** One read pass for the exact local original. Status 1 proves successful EVM
 * execution and consumed fees, never the intended approval, lock or payment.
 * No observation releases holds, authorizes replacement or submits anything. */
export function observeBaseBullOriginalExecution(original: BaseBullOriginalWalletEntry,
  sources: readonly [BaseBullReceiptSource, BaseBullReceiptSource]) {
  return observeExecution(original, sources, false);
}

/** Legacy failed-call contract, including byte-identical v1 witnesses. Successful,
 * missing, inconsistent or pruned receipts still return no revert evidence. */
export async function observeBaseBullOriginalRevert(original: BaseBullOriginalWalletEntry,
  sources: readonly [BaseBullReceiptSource, BaseBullReceiptSource]) {
  const result = await observeExecution(original, sources, true);
  return result?.outcome === "revert" ? result.witness : null;
}
