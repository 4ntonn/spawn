import { Interface } from "ethers/abi";
import { Transaction } from "ethers/transaction";
import { assert, hash } from "../common";
import { bullHireChains } from "./bull-hire";
import type { BullOrder, BullSettlementKind } from "./bull-funded-order";
import type { BullBaseGas } from "./bull-base-signed";
import type { BullBaseBuyerWalletJournal } from "./bull-base-buyer-wallet";

const base = bullHireChains.base;
const abi = new Interface([
  "function approve(address spender,uint256 amount)",
  "function release(uint256)",
  "function refund(uint256)",
]);
const address = /^0x[0-9a-f]{40}$/;
const txHash = /^0x[0-9a-f]{64}$/;
type BuyerJournal = Pick<BullBaseBuyerWalletJournal, "read">;
type TerminalJournal = Pick<BullBaseBuyerWalletJournal, "read" | "readAttestation">;

function check(ok: unknown, code = "BULL_SETTLEMENT_SIGNING_MISMATCH"): asserts ok {
  assert(ok, code, 409);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function uint(value: string) {
  check(typeof value === "string" && /^(0|[1-9][0-9]{0,77})$/.test(value));
  const n = BigInt(value);
  check(n < 1n << 256n);
  return n;
}

function decodeTx(raw: string, code = "BULL_SETTLEMENT_SIGNING_MISMATCH") {
  try {
    return Transaction.from(raw);
  } catch {
    check(false, code);
  }
}

/** Read the original, trusted wallet journal, never a buyer-supplied fee total.
 * This first profile requires both buyer steps; external allowance/funding
 * histories are deliberately ineligible until a separate evidence adapter exists.
 * Use reserved maxima, not observed fees, so outstanding exposure is not freed.
 */
export function readBaseBullBuyerFeeReservations(order: BullOrder, journal: BuyerJournal) {
  check(
    isRecord(order) &&
      isRecord(order.terms) &&
      isRecord(journal) &&
      typeof journal.read === "function",
    "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
  );
  const { terms } = order;
  let held = 0n;
  let approvalNonce = -1;
  let approvalHash = "";
  for (const step of ["approve", "fund"] as const) {
    const saved = journal.read(terms.order_id, step);
    check(saved && saved.transaction_hash && txHash.test(saved.transaction_hash) && isRecord(saved.request),
      "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED");
    const { request_id, ...request } = saved.request;
    check(
      request_id === hash(request) &&
      request.order_id === terms.order_id &&
      request.order_digest === order.order_digest &&
      request.step === step &&
      request.sender === terms.payer &&
      request.max_gas_cost_wei === terms.max_gas_cost_wei,
      "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
    );
    const tx = decodeTx(request.unsigned_transaction, "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED");
    check(
      tx.type === 2 && tx.chainId === BigInt(base.id) &&
      !tx.isSigned() &&
      tx.accessList?.length === 0 && tx.gasLimit >= 21000n &&
      tx.maxFeePerGas !== null && tx.maxFeePerGas > 0n &&
      tx.maxPriorityFeePerGas !== null && tx.maxPriorityFeePerGas <= tx.maxFeePerGas &&
      Number.isSafeInteger(tx.nonce) && tx.nonce >= 0 &&
      tx.unsignedSerialized === request.unsigned_transaction,
      "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
    );
    if (step === "approve") {
      check(
        tx.to?.toLowerCase() === terms.token && tx.value === 0n &&
        tx.data === abi.encodeFunctionData("approve", [terms.contract, terms.amount_micro]),
        "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
      );
      approvalHash = saved.transaction_hash;
      approvalNonce = tx.nonce;
    } else {
      check(
        tx.to?.toLowerCase() === terms.contract &&
        tx.value <= uint(terms.max_protocol_fee_wei) &&
        (!terms.fee_quote || tx.value === uint(terms.fee_quote.fee_wei)) &&
        tx.nonce > approvalNonce && saved.transaction_hash !== approvalHash &&
        saved.transaction_hash === order.funding_tx &&
        saved.transaction_hash === order.lock?.transaction_hash,
        "BULL_ORIGINAL_BUYER_FEE_EVIDENCE_REQUIRED",
      );
    }
    held += tx.gasLimit * tx.maxFeePerGas + uint(request.additional_fee_bound_wei);
    if (step === "fund") return { held, approvalHash, fundingNonce: tx.nonce };
  }
  throw new Error("unreachable");
}

function ownDataField(obj: unknown, key: string, code: string): unknown {
  check(isRecord(obj), code);
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    check(false, code);
  }
  check(desc !== undefined && desc.enumerable === true && "value" in desc, code);
  return desc.value;
}

export function readBaseBullTerminalFeeReservations(order: BullOrder, journal: TerminalJournal) {
  const prior = readBaseBullBuyerFeeReservations(order, journal);
  check(typeof journal.readAttestation === "function", "BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
  const attestation = journal.readAttestation(order);
  if (attestation === null) {
    return { ...prior, attestation: null, held: prior.held };
  }
  const buyerHeld = ownDataField(attestation, "buyer_held", "BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
  const approvalTxHash = ownDataField(
    attestation,
    "approval_transaction_hash",
    "BULL_ATTESTATION_FEE_HISTORY_REQUIRED",
  );
  const bound = ownDataField(attestation, "bound", "BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
  check(
    buyerHeld === prior.held &&
      approvalTxHash === prior.approvalHash &&
      typeof bound === "bigint" &&
      bound >= 0n,
    "BULL_ATTESTATION_FEE_HISTORY_REQUIRED",
  );
  return { ...prior, attestation, held: prior.held + bound };
}

/** Canonical, sign-only direct terminal call for the already admitted Base v5 profile.
 * The caller must persist the entire request before asking a wallet to sign;
 * this pure adapter does not grant wallet authority or submit to a node.
 */
const GAS_FIELDS = [
  "nonce",
  "gas_limit",
  "max_fee_per_gas_wei",
  "max_priority_fee_per_gas_wei",
] as const;

export function snapshotBaseBullSettlementGas(gas: unknown): BullBaseGas {
  check(isRecord(gas));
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

export function prepareBaseBullSettlementRequest(
  order: BullOrder,
  kind: BullSettlementKind,
  gas: BullBaseGas,
  additionalFeeBoundWei: string,
  journal: TerminalJournal,
  nowSeconds: number,
) {
  check(isRecord(order) && isRecord(order.terms));
  const safeGas = snapshotBaseBullSettlementGas(gas);
  const { terms, lock, review, delivery } = order;
  check(
    terms.chain === "base" && terms.chain_id === base.id &&
    terms.contract === base.agreement && terms.token === base.token &&
    [terms.payer, terms.payee, terms.arbiter].every(a =>
      address.test(a) && BigInt(a) !== 0n && a !== terms.contract && a !== terms.token) &&
    new Set([terms.payer, terms.payee, terms.arbiter]).size === 3 &&
    order.order_digest === hash(terms) &&
    lock && order.funding_tx === lock.transaction_hash &&
    !order.terminal && !order.deferred_credit && !order.settlement_intent &&
    Number.isSafeInteger(nowSeconds) && nowSeconds > 0 &&
    Number.isSafeInteger(terms.expires_at_seconds) && terms.expires_at_seconds > 0,
  );
  const agreementId = uint(lock.agreement_id);
  // Agreement ids start at 1, as attestation already requires: a stored
  // lock naming agreement 0 would otherwise mint a release(0)/refund(0)
  // request against an agreement that never existed.
  check(agreementId > 0n);
  if (kind === "release") {
    check(
      nowSeconds < terms.expires_at_seconds &&
      order.status === "reviewed" && order.job_id === terms.order_id &&
      delivery && review?.decision === "accept" &&
      review.order_digest === order.order_digest &&
      review.arbiter === terms.arbiter && review.receipt_id &&
      review.owner_id !== order.approvals.buyer.owner_id &&
      review.owner_id !== order.approvals.seller.owner_id &&
      hash(review.delivery) === hash(delivery),
      "BULL_ACCEPTED_DELIVERY_REQUIRED",
    );
  } else {
    check(kind === "refund" && nowSeconds > terms.expires_at_seconds,
      "BULL_REFUND_NOT_AVAILABLE");
  }
  const prior = readBaseBullTerminalFeeReservations(order, journal);
  if (kind === "release") {
    check(prior.attestation?.finalized && prior.attestation.transaction_hash &&
      txHash.test(prior.attestation.transaction_hash) && safeGas.nonce > prior.attestation.nonce,
      "BULL_FINALIZED_ORIGINAL_ATTESTATION_REQUIRED");
  }
  const limit = uint(safeGas.gas_limit), maxFee = uint(safeGas.max_fee_per_gas_wei);
  const priority = uint(safeGas.max_priority_fee_per_gas_wei);
  check(
    Number.isSafeInteger(safeGas.nonce) && safeGas.nonce >= 0 &&
    (kind !== "refund" || safeGas.nonce > prior.fundingNonce) &&
    limit >= 21000n && maxFee > 0n && priority <= maxFee,
  );
  const additional = uint(additionalFeeBoundWei);
  const settlement = limit * maxFee + additional;
  const aggregate = prior.held + settlement;
  check(aggregate <= uint(terms.max_gas_cost_wei), "BULL_AGGREGATE_GAS_LIMIT");
  const unsigned = Transaction.from({
    type: 2, chainId: base.id, nonce: safeGas.nonce, to: terms.contract,
    data: abi.encodeFunctionData(kind, [agreementId]), value: 0n,
    gasLimit: limit, maxFeePerGas: maxFee, maxPriorityFeePerGas: priority,
    accessList: [],
  }).unsignedSerialized;
  const request = {
    schema: "spawn.bull-base-settlement-wallet-request.v1" as const,
    order_id: terms.order_id,
    order_digest: order.order_digest,
    agreement_id: lock.agreement_id,
    kind,
    ...(prior.attestation ? { attestation_request_id: prior.attestation.request_id } : {}),
    ...(kind === "release" && prior.attestation ? { attestation_transaction_hash: prior.attestation.transaction_hash } : {}),
    sender: kind === "release" ? terms.arbiter : terms.payer,
    review_receipt_id: review?.receipt_id ?? null,
    review_digest: review ? hash(review) : null,
    approval_transaction_hash: prior.approvalHash,
    funding_transaction_hash: lock.transaction_hash,
    unsigned_transaction: unsigned,
    additional_fee_bound_wei: additionalFeeBoundWei,
    prior_gas_bound_wei: prior.held.toString(),
    settlement_gas_bound_wei: settlement.toString(),
    aggregate_gas_bound_wei: aggregate.toString(),
    max_gas_cost_wei: terms.max_gas_cost_wei,
  };
  return { ...request, request_id: hash(request) };
}
export type BullBaseSettlementRequest = ReturnType<typeof prepareBaseBullSettlementRequest>;

/** Reconstruct against current order and original holds, then independently
 * decode the signature. The trusted wallet mandate must authorize this exact
 * request separately, and enforce additional Base charges before any submit.
 * A signed hash is not proof of broadcast, finality, or available fee authority.
 */
function snapshotSettlementRequest(request: unknown): BullBaseSettlementRequest {
  check(isRecord(request));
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
  check(
    typeof out.unsigned_transaction === "string" &&
      typeof out.kind === "string" &&
      typeof out.additional_fee_bound_wei === "string",
  );
  return out as unknown as BullBaseSettlementRequest;
}

export function verifyBaseBullSettlementSignature(
  order: BullOrder,
  request: BullBaseSettlementRequest,
  raw: string,
  journal: TerminalJournal,
  nowSeconds: number,
) {
  const safeRequest = snapshotSettlementRequest(request);
  const unsigned = decodeTx(safeRequest.unsigned_transaction);
  const expected = prepareBaseBullSettlementRequest(order, safeRequest.kind, {
    nonce: unsigned.nonce,
    gas_limit: unsigned.gasLimit.toString(),
    max_fee_per_gas_wei: unsigned.maxFeePerGas?.toString() ?? "",
    max_priority_fee_per_gas_wei: unsigned.maxPriorityFeePerGas?.toString() ?? "",
  }, safeRequest.additional_fee_bound_wei, journal, nowSeconds);
  check(hash(safeRequest) === hash(expected));
  check(typeof raw === "string" && raw.length <= 4098 && /^0x02(?:[0-9a-fA-F]{2})+$/.test(raw));
  try {
    const tx = Transaction.from(raw);
    check(
      tx.isSigned() && tx.type === 2 && tx.chainId === BigInt(base.id) &&
      tx.serialized === raw.toLowerCase() && tx.unsignedSerialized === expected.unsigned_transaction &&
      tx.from?.toLowerCase() === expected.sender && tx.hash,
    );
    return tx.hash;
  } catch {
    check(false);
  }
}
