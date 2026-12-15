import { Interface } from "ethers/abi";
import { Transaction } from "ethers/transaction";
import { z } from "zod";
import { assert, hash } from "../common";
import {
  baseBullBlockAt,
  baseBullEvidenceUnavailable,
  baseBullNotYet,
  baseBullPositionedLog,
  baseBullQuantity,
  baseBullTransaction,
  finalizedBaseBullReceipt,
  readOriginalBaseBullLock,
  verifyBaseBullFunding,
  type BullBaseRpc,
} from "./bull-base-funding";
import { readBaseBullBuyerFeeReservations } from "./bull-base-settlement-signed";
import type { BullBaseBuyerWalletJournal } from "./bull-base-buyer-wallet";
import type { BullBaseGas } from "./bull-base-signed";
import type { BullOrder } from "./bull-funded-order";
import { bullHireChains } from "./bull-hire";

// Sourcify Base 8453 match 60386460, BullAgreement.sol lines 202–211.
const abi = new Interface([
  "function attest(uint256 id,uint256 index)",
  "function attested(uint256 id,uint256 index) view returns (bool)",
  "event Attested(uint256 indexed id,uint256 index,address indexed by)",
]);
const base = bullHireChains.base;
const digest = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .toLowerCase();
function check(ok: unknown, code = "BULL_ATTESTATION_MISMATCH"): asserts ok {
  assert(ok, code, 409);
}
function parseCheck<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  check(parsed.success);
  return parsed.data;
}
/** A null node reply is evidence not served yet, never a mismatch. */
function nodeReply<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  if (value === null) throw baseBullEvidenceUnavailable();
  return parseCheck(schema, value);
}
function uint(value: string) {
  check(typeof value === "string" && /^(0|[1-9]\d{0,77})$/.test(value));
  const n = BigInt(value);
  check(n < 1n << 256n);
  return n;
}

function reviewedCall(order: BullOrder) {
  const { terms, lock, review, delivery } = order;
  check(
    terms.chain === "base" &&
      terms.chain_id === base.id &&
      terms.contract === base.agreement &&
      terms.token === base.token &&
      order.order_digest === hash(terms) &&
      lock &&
      order.funding_tx === lock.transaction_hash &&
      uint(lock.agreement_id) > 0n,
  );
  check(
    order.job_id === terms.order_id &&
      delivery &&
      review?.decision === "accept" &&
      review.order_digest === order.order_digest &&
      review.arbiter === terms.arbiter &&
      review.owner_id !== order.approvals.buyer.owner_id &&
      review.owner_id !== order.approvals.seller.owner_id &&
      review.receipt_id &&
      hash(review.delivery) === hash(delivery),
    "BULL_ACCEPTED_DELIVERY_REQUIRED",
  );
  const checkpoint = order.review_checkpoint;
  check(
    checkpoint &&
      checkpoint.review_receipt_id === review.receipt_id &&
      Number.isSafeInteger(checkpoint.block_number) &&
      checkpoint.block_number >= lock.block_number &&
      Number.isSafeInteger(checkpoint.recorded_at_ms) &&
      checkpoint.recorded_at_ms > 0 &&
      digest.safeParse(checkpoint.block_hash).success,
    "BULL_REVIEW_CHECKPOINT_REQUIRED",
  );
  return {
    anchor_block_hash: checkpoint.block_hash,
    anchor_block_number: checkpoint.block_number,
    review_recorded_at_ms: checkpoint.recorded_at_ms,
    order_id: terms.order_id,
    order_digest: order.order_digest,
    agreement_id: lock.agreement_id,
    sender: terms.arbiter,
    to: terms.contract,
    data: abi.encodeFunctionData("attest", [lock.agreement_id, 0]),
    value: "0" as const,
    review_digest: hash(review),
    review_receipt_id: review.receipt_id,
    funding_transaction_hash: lock.transaction_hash,
    expires_at_seconds: terms.expires_at_seconds,
  };
}

function activeReview(order: BullOrder) {
  check(
    order.status === "reviewed" &&
      !order.settlement_intent &&
      !order.terminal &&
      !order.deferred_credit &&
      !order.observed_settlement,
    "BULL_CURRENT_REVIEW_REQUIRED",
  );
}

/** Operator-side read after the independent decision, while the sole condition is still unmet.
 * This block anchors chronology even though the on-chain function accepts no review digest. */
export async function prepareBaseBullAttestation(order: BullOrder, rpc: BullBaseRpc) {
  activeReview(order);
  const call = reviewedCall(order);
  const funding = await verifyBaseBullFunding(order.terms, call.funding_transaction_hash, rpc);
  check(funding && hash(funding) === hash(order.lock), "BULL_ORIGINAL_FUNDING_REQUIRED");
  const anchor = await baseBullBlockAt(BigInt(call.anchor_block_number), rpc);
  check(anchor.hash === call.anchor_block_hash && anchor.timestamp < BigInt(call.expires_at_seconds));
  return call;
}
export type BaseBullAttestationCall = Awaited<ReturnType<typeof prepareBaseBullAttestation>>;

function ownDataField(obj: unknown, key: string): unknown {
  check(obj !== null && typeof obj === "object" && !Array.isArray(obj));
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    check(false);
  }
  check(desc !== undefined && desc.enumerable === true && "value" in desc);
  return desc.value;
}

function boundCall(order: BullOrder, observed: BaseBullAttestationCall) {
  const expected = reviewedCall(order);
  for (const field of Object.keys(expected) as (keyof typeof expected)[]) {
    check(expected[field] === ownDataField(observed, field));
  }
  return expected;
}

const GAS_FIELDS = [
  "nonce",
  "gas_limit",
  "max_fee_per_gas_wei",
  "max_priority_fee_per_gas_wei",
] as const;

export function snapshotBaseBullAttestationGas(gas: unknown): BullBaseGas {
  check(gas !== null && typeof gas === "object" && !Array.isArray(gas));
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(gas);
  } catch {
    check(false);
  }
  const allowed = new Set<string | symbol>(GAS_FIELDS);
  for (const key of ownKeys) {
    check(allowed.has(key));
  }
  const out: Record<string, unknown> = {};
  for (const field of GAS_FIELDS) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(gas, field);
    } catch {
      check(false);
    }
    check(desc !== undefined && desc.enumerable === true && "value" in desc);
    out[field] = desc.value;
  }
  return out as unknown as BullBaseGas;
}

/** Build only from a host-observed anchor and original buyer holds. The full request
 * must be reserved before signature and a settlement must retain this reservation. */
export function prepareBaseBullAttestationRequest(
  order: BullOrder,
  observed: BaseBullAttestationCall,
  gas: BullBaseGas,
  additionalFeeBoundWei: string,
  journal: Pick<BullBaseBuyerWalletJournal, "read">,
  nowSeconds: number,
) {
  activeReview(order);
  const call = boundCall(order, observed);
  check(Number.isSafeInteger(nowSeconds) && nowSeconds > 0 && nowSeconds < call.expires_at_seconds);
  const safeGas = snapshotBaseBullAttestationGas(gas);
  const prior = readBaseBullBuyerFeeReservations(order, journal);
  const limit = uint(safeGas.gas_limit),
    maxFee = uint(safeGas.max_fee_per_gas_wei);
  const priority = uint(safeGas.max_priority_fee_per_gas_wei);
  check(
    Number.isSafeInteger(safeGas.nonce) && safeGas.nonce >= 0 && limit >= 21000n && maxFee > 0n && priority <= maxFee,
  );
  const fee = limit * maxFee + uint(additionalFeeBoundWei);
  check(prior.held + fee <= uint(order.terms.max_gas_cost_wei), "BULL_AGGREGATE_GAS_LIMIT");
  const unsigned = Transaction.from({
    type: 2,
    chainId: base.id,
    nonce: safeGas.nonce,
    gasLimit: limit,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: priority,
    accessList: [],
    to: call.to,
    data: call.data,
    value: 0n,
  });
  const request = {
    schema: "spawn.bull-base-attestation-wallet-request.v1" as const,
    ...call,
    unsigned_transaction: unsigned.unsignedSerialized,
    additional_fee_bound_wei: additionalFeeBoundWei,
    approval_transaction_hash: prior.approvalHash,
    prior_gas_bound_wei: prior.held.toString(),
    attestation_gas_bound_wei: fee.toString(),
    aggregate_gas_bound_wei: (prior.held + fee).toString(),
    max_gas_cost_wei: order.terms.max_gas_cost_wei,
  };
  return { ...request, request_id: hash(request) };
}
export type BullBaseAttestationRequest = ReturnType<typeof prepareBaseBullAttestationRequest>;

/** Recover only the original journal-pinned transaction. A repeat attest emits the
 * same event, including in the same block: establish the first transition explicitly.
 * Evidence a node has not served yet (a null transaction, header or log page)
 * returns null, the same not-yet result as a missing receipt. */
export async function observeBaseBullAttestation(
  ...args: Parameters<typeof observeAttestation>
) {
  return baseBullNotYet(observeAttestation(...args));
}
function snapshotAttestationRequest(request: unknown): BullBaseAttestationRequest {
  check(request !== null && typeof request === "object" && !Array.isArray(request));
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(request);
  } catch {
    check(false);
  }
  const out: Record<string, unknown> = {};
  for (const key of ownKeys) {
    check(typeof key === "string");
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(request, key);
    } catch {
      check(false);
    }
    check(desc !== undefined && desc.enumerable === true && "value" in desc);
    out[key] = desc.value;
  }
  check(typeof out.unsigned_transaction === "string");
  return out as unknown as BullBaseAttestationRequest;
}

async function observeAttestation(
  order: BullOrder,
  request: BullBaseAttestationRequest,
  pinnedTxHash: string,
  rpc: BullBaseRpc,
) {
  const safeRequest = snapshotAttestationRequest(request);
  const { request_id, ...body } = safeRequest;
  check(hash(body) === request_id);
  const call = boundCall(order, safeRequest);
  let reserved: Transaction;
  try {
    reserved = Transaction.from(safeRequest.unsigned_transaction);
  } catch {
    check(false);
  }
  check(
    !reserved.isSigned() &&
      reserved.type === 2 &&
      reserved.unsignedSerialized === safeRequest.unsigned_transaction &&
      reserved.chainId === BigInt(base.id) &&
      reserved.to?.toLowerCase() === call.to &&
      reserved.value === 0n &&
      reserved.data === call.data &&
      reserved.accessList?.length === 0,
  );
  const txHash = parseCheck(digest, pinnedTxHash);
  const proof = await finalizedBaseBullReceipt(txHash, rpc);
  if (!proof) return null;
  const { block, receipt } = proof;
  check(
    receipt.from === call.sender &&
      block.number > BigInt(call.anchor_block_number) &&
      block.timestamp < BigInt(call.expires_at_seconds) &&
      BigInt(call.review_recorded_at_ms) < block.timestamp * 1000n,
  );
  const original = await readOriginalBaseBullLock(order.terms, call.funding_transaction_hash, rpc);
  check(original && hash(original.lock) === hash(order.lock));
  const anchor = await baseBullBlockAt(BigInt(call.anchor_block_number), rpc);
  check(anchor.hash === call.anchor_block_hash && anchor.timestamp < block.timestamp);
  const tx = nodeReply(
    baseBullTransaction.extend({
      blockNumber: baseBullQuantity,
      transactionIndex: baseBullQuantity,
      chainId: baseBullQuantity,
      type: baseBullQuantity,
      nonce: baseBullQuantity,
      gas: baseBullQuantity,
      maxFeePerGas: baseBullQuantity,
      maxPriorityFeePerGas: baseBullQuantity,
      accessList: z.tuple([]),
    }),
    await rpc("eth_getTransactionByHash", [txHash]),
  );
  check(
    tx.hash === txHash &&
      tx.blockHash === block.hash &&
      tx.blockNumber === block.number &&
      tx.transactionIndex === receipt.transactionIndex &&
      tx.from === call.sender &&
      tx.to === call.to &&
      tx.input === call.data &&
      tx.value === 0n &&
      tx.chainId === reserved.chainId &&
      tx.type === 2n &&
      tx.nonce === BigInt(reserved.nonce) &&
      tx.gas === reserved.gasLimit &&
      tx.maxFeePerGas === reserved.maxFeePerGas &&
      tx.maxPriorityFeePerGas === reserved.maxPriorityFeePerGas,
  );
  const event = abi.encodeEventLog("Attested", [call.agreement_id, 0, call.sender]);
  const matches = (log: (typeof receipt.logs)[number]) =>
    log.address === call.to &&
    log.data === event.data &&
    log.topics.length === event.topics.length &&
    log.topics.every((topic, index) => topic === event.topics[index]);
  check(receipt.logs.filter(matches).length === 1);
  const parentNumber = block.number - 1n;
  const parent = await baseBullBlockAt(parentNumber, rpc);
  check(parent.timestamp < block.timestamp);
  const prior = await rpc("eth_call", [
    { to: call.to, data: abi.encodeFunctionData("attested", [call.agreement_id, 0]) },
    { blockHash: parent.hash, requireCanonical: true },
  ]);
  check(prior === abi.encodeFunctionResult("attested", [false]));
  const logs = nodeReply(
    z.array(baseBullPositionedLog),
    await rpc("eth_getLogs", [
      {
        blockHash: block.hash,
        address: call.to,
        topics: event.topics,
      },
    ]),
  );
  check(
    logs.every(
      (log) =>
        log.blockHash === block.hash &&
        log.blockNumber === block.number &&
        log.address === call.to &&
        log.topics.length === event.topics.length &&
        log.topics.every((topic, index) => topic === event.topics[index]),
    ),
  );
  const conditionEvents = logs.filter(matches);
  const first = conditionEvents.filter((log) => log.transactionIndex <= receipt.transactionIndex);
  check(
    first.length === 1 &&
      first[0].transactionHash === txHash &&
      first[0].transactionIndex === receipt.transactionIndex,
  );
  return {
    transaction_hash: txHash,
    block_hash: block.hash,
    block_number: Number(block.number),
    transaction_index: Number(receipt.transactionIndex),
    block_timestamp_seconds: Number(block.timestamp),
    agreement_id: call.agreement_id,
    review_digest: call.review_digest,
    request_id,
  };
}
export type BaseBullAttestationReceipt = NonNullable<Awaited<ReturnType<typeof observeBaseBullAttestation>>>;
