import { z } from "zod";
import { Interface } from "ethers/abi";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { bullHireChains } from "./bull-hire";
import { matchBaseBullIndirectTrace } from "./bull-base-indirect-trace";

/** An operator-selected Base execution node. Returns JSON-RPC result, throws on RPC error. */
export type BullBaseRpc = (
  method: string,
  params: readonly unknown[],
) => Promise<unknown>;

export interface BaseBullFundingTerms {
  chain: "base";
  contract: string;
  token: string;
  payer: string;
  payee: string;
  arbiter: string;
  amount_micro: string;
  terms_hash: string;
  expires_at_seconds: number;
}

// BullAgreement v5, Base chain 8453, deployed at block 64410952. These selectors
// and layouts come from the verified contract, rather than Bull's agreement API.
// https://sourcify.dev/server/v2/contract/8453/0x6d2497add067d06490b6d9ed2a1f80710b4ec404?fields=abi,signatures
const agreement = "0x6d2497add067d06490b6d9ed2a1f80710b4ec404";
const created =
  "0x2fb6abb752f03c515bec9dcf9ac7f931bb63cdf1d23d2b1db65811034e38c7d0";
const transfer =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const address = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/)
  .toLowerCase();
const digest = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/)
  .toLowerCase();
const quantity = z
  .string()
  .regex(/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/)
  .transform((v) => BigInt(v));
const logSchema = z.object({
  address,
  topics: z.array(digest).max(4),
  data: z
    .string()
    .regex(/^0x(?:[0-9a-fA-F]{2})*$/)
    .toLowerCase(),
  transactionHash: digest,
  blockHash: digest,
  removed: z.literal(false).optional(),
});
const receiptSchema = z.object({
  transactionHash: digest,
  blockHash: digest,
  blockNumber: quantity,
  transactionIndex: quantity,
  from: address,
  to: address,
  status: z.enum(["0x0", "0x1"]),
  logs: z.array(logSchema),
});
const headerSchema = z.object({
  hash: digest,
  number: quantity,
  timestamp: quantity,
});
const canonicalSchema = headerSchema.extend({ transactions: z.array(digest) });
const termsSchema = z.object({
  chain: z.literal("base"),
  contract: address,
  token: address,
  payer: address,
  payee: address,
  arbiter: address,
  amount_micro: z.string().regex(/^[1-9]\d{0,77}$/),
  terms_hash: digest,
  expires_at_seconds: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

function word(v: bigint | number | string): string {
  return BigInt(v).toString(16).padStart(64, "0");
}

function requireMatch(ok: unknown): asserts ok {
  assert(ok, "BULL_BASE_FUNDING_EVIDENCE_MISMATCH", 409);
}

/** Remote data that does not have the expected shape is evidence that does
 * not match, reported with the same typed code. */
function parseCheck<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
): z.output<Schema> {
  try {
    const parsed = schema.safeParse(value);
    requireMatch(parsed.success);
    return parsed.data;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("BULL_BASE_FUNDING_EVIDENCE_MISMATCH", 409);
  }
}

/** A node that returns null for a transaction, header or log page has not
 * served that evidence yet. A later read can serve it, as with a missing
 * receipt, so this is never a mismatch. */
const unavailableCode = "BULL_BASE_EVIDENCE_UNAVAILABLE";
function unavailable() {
  return new DomainError(unavailableCode, 503, true);
}
function nodeReply<Schema extends z.ZodType>(
  schema: Schema,
  value: unknown,
): z.output<Schema> {
  if (value === null) throw unavailable();
  return parseCheck(schema, value);
}

/** The exported observers keep their existing not-yet result: unavailable
 * evidence returns null, the same as a missing receipt, so no caller clears
 * or fails its recorded original. */
async function notYet<T>(read: Promise<T>): Promise<T | null> {
  try {
    return await read;
  } catch (error) {
    if (error instanceof DomainError && error.code === unavailableCode) return null;
    throw error;
  }
}

function checkedTerms(expected: BaseBullFundingTerms) {
  const terms = parseCheck(termsSchema, expected);
  const parties = [terms.payer, terms.payee, terms.arbiter];
  requireMatch(
    terms.contract === agreement &&
      terms.token === bullHireChains.base.token &&
      !parties.includes("0x" + "0".repeat(40)) &&
      new Set(parties).size === 3 &&
      BigInt(terms.amount_micro) < 1n << 256n,
  );
  return terms;
}

export {
  blockAt as baseBullBlockAt, finalizedReceipt as finalizedBaseBullReceipt,
  readOriginalLock as readOriginalBaseBullLock, positionedLog as baseBullPositionedLog,
  claimTransaction as baseBullTransaction, quantity as baseBullQuantity,
  unavailable as baseBullEvidenceUnavailable, notYet as baseBullNotYet,
};

async function finalizedReceipt(tx: string, rpc: BullBaseRpc) {
  return finalizedReceiptAt(tx, rpc, agreement);
}
// Only the opt-in traced observer can select a non-Bull outer destination.
async function finalizedReceiptAt(tx: string, rpc: BullBaseRpc, target: string) {
  requireMatch(typeof rpc === "function");
  requireMatch(nodeReply(quantity, await rpc("eth_chainId", [])) === 8453n);
  const rawReceipt = await rpc("eth_getTransactionReceipt", [tx]);
  if (rawReceipt === null) return null;
  const receipt = nodeReply(receiptSchema, rawReceipt);
  requireMatch(receipt.transactionHash === tx);
  const finalized = nodeReply(
    headerSchema,
    await rpc("eth_getBlockByNumber", ["finalized", false]),
  );
  if (receipt.blockNumber > finalized.number) return null;

  const block = nodeReply(
    canonicalSchema,
    await rpc("eth_getBlockByNumber", [
      "0x" + receipt.blockNumber.toString(16),
      false,
    ]),
  );
  if (block.hash !== receipt.blockHash) return null;
  requireMatch(
    block.number === receipt.blockNumber &&
      receipt.blockNumber <= BigInt(Number.MAX_SAFE_INTEGER) &&
      receipt.transactionIndex < BigInt(block.transactions.length) &&
      block.transactions[Number(receipt.transactionIndex)] === tx &&
      receipt.status === "0x1" &&
      receipt.to === target,
  );
  requireMatch(
    receipt.logs.every(
      (log) => log.transactionHash === tx && log.blockHash === block.hash,
    ),
  );
  return { receipt, block, finalized };
}

type AgreementState = "open" | "attested_open" | "expired_open" | "released" | "refunded";
async function verifyAgreementState(
  terms: BaseBullFundingTerms,
  id: string,
  status: AgreementState,
  hash: string,
  rpc: BullBaseRpc,
) {
  const at = { blockHash: hash, requireCanonical: true };
  const call = (data: string) => rpc("eth_call", [{ to: agreement, data }, at]);
  const [state, conditions] = await Promise.all([
    call("0xd5a7420d" + id),
    call("0x3c5da3e1" + id),
  ]);
  // The verified v5 ABI returns a static Agreement tuple and a dynamic Condition[].
  const code = { open: 1, attested_open: 1, expired_open: 1, released: 2, refunded: 3 }[status];
  const fields = [
    terms.payer,
    terms.payee,
    terms.token,
    terms.amount_micro,
    terms.expires_at_seconds,
    code,
    terms.terms_hash,
  ];
  const soleArbiter = [32, 1, 32, 1, terms.arbiter, 128, 0, 0];
  requireMatch(
    typeof state === "string" &&
      state.toLowerCase() === "0x" + fields.map(word).join("") &&
      typeof conditions === "string" &&
      conditions.toLowerCase() === "0x" + soleArbiter.map(word).join(""),
  );
  if (status === "open" || status === "attested_open" || status === "released") {
    const attestation = await call("0x1845a4af" + id + word(0));
    requireMatch(attestation === "0x" + word(status === "open" ? 0 : 1));
  }
}

/**
 * Re-read a recorded original transaction. Only a direct payer -> Bull v5
 * arbiter escrow in Base USDC is eligible. No provider response is accepted.
 * null means the transaction does not yet have a canonical finalized receipt.
 */
async function readOriginalLock(
  expected: BaseBullFundingTerms,
  transactionHash: string,
  rpc: BullBaseRpc,
) {
  const terms = checkedTerms(expected),
    tx = parseCheck(digest, transactionHash);
  const proof = await finalizedReceipt(tx, rpc);
  if (!proof) return null;
  const { receipt, block, finalized } = proof;
  requireMatch(receipt.from === terms.payer);
  const amount = BigInt(terms.amount_micro);
  const events = receipt.logs.filter(
    (log) => log.address === agreement && log.topics[0] === created,
  );
  const payments = receipt.logs.filter(
    (log) => log.address === terms.token && log.topics[0] === transfer,
  );
  requireMatch(events.length === 1 && payments.length === 1);
  const event = events[0],
    payment = payments[0];
  const payerTopic = "0x" + word(terms.payer),
    payeeTopic = "0x" + word(terms.payee);
  requireMatch(
    event.topics.length === 4 &&
      event.topics[2] === payerTopic &&
      event.topics[3] === payeeTopic &&
      event.data ===
        "0x" +
          word(terms.token) +
          word(amount) +
          word(terms.expires_at_seconds) +
          terms.terms_hash.slice(2),
  );
  requireMatch(
    payment.topics.length === 3 &&
      payment.topics[1] === payerTopic &&
      payment.topics[2] === "0x" + word(agreement) &&
      payment.data === "0x" + word(amount),
  );
  const id = event.topics[1].slice(2);
  requireMatch(BigInt("0x" + id) > 0n);

  return {
    terms,
    id,
    tx,
    block,
    finalized,
    fundingIndex: receipt.transactionIndex,
    lock: {
      agreement_id: BigInt("0x" + id).toString(),
      transaction_hash: tx,
      block_hash: block.hash,
      block_number: Number(block.number),
    },
  };
}

/** The normal admission path continues to reject pre-attested open agreements. */
export async function verifyBaseBullFunding(
  ...args: Parameters<typeof verifyFunding>
) {
  return notYet(verifyFunding(...args));
}
async function verifyFunding(
  expected: BaseBullFundingTerms,
  transactionHash: string,
  rpc: BullBaseRpc,
  mode: "admit" | "recover_expired_open" = "admit",
) {
  const original = await readOriginalLock(expected, transactionHash, rpc);
  if (!original) return null;
  const { terms, id, finalized } = original;
  // Late observation must still recover the original lock for refund. Use a
  // finalized post-expiry view for that purpose, never for work admission.
  if (mode === "recover_expired_open") {
    if (finalized.timestamp <= BigInt(terms.expires_at_seconds)) return null;
    await verifyAgreementState(terms, id, "expired_open", finalized.hash, rpc);
  } else {
    requireMatch(mode === "admit");
    const head = nodeReply(
      headerSchema,
      await rpc("eth_getBlockByNumber", ["latest", false]),
    );
    requireMatch(
      head.number >= finalized.number &&
        head.timestamp >= finalized.timestamp &&
        head.timestamp < BigInt(terms.expires_at_seconds) &&
        Date.now() < terms.expires_at_seconds * 1000,
    );
    await verifyAgreementState(terms, id, "open", head.hash, rpc);
  }
  return original.lock;
}

/** A read-only snapshot of an already attested, still-open original agreement.
 * The state getter is pinned by the existing v5 read ABI. This does NOT verify
 * an attestation transaction or the review that caused it, reserve its fee,
 * admit new work, or authorize release. Never substitute it for admission.
 */
export async function observeBaseBullAttestedOpen(
  ...args: Parameters<typeof observeAttestedOpen>
) {
  return notYet(observeAttestedOpen(...args));
}
async function observeAttestedOpen(
  expected: BaseBullFundingTerms,
  transactionHash: string,
  rpc: BullBaseRpc,
) {
  const original = await readOriginalLock(expected, transactionHash, rpc);
  if (!original) return null;
  const { terms, id, finalized, lock } = original;
  requireMatch(finalized.timestamp < BigInt(terms.expires_at_seconds) &&
    finalized.number <= BigInt(Number.MAX_SAFE_INTEGER) &&
    finalized.timestamp <= BigInt(Number.MAX_SAFE_INTEGER));
  await verifyAgreementState(terms, id, "attested_open", finalized.hash, rpc);
  return {
    lock,
    attested: true as const,
    condition_index: 0 as const,
    finalized_block_hash: finalized.hash,
    finalized_block_number: Number(finalized.number),
    finalized_timestamp_seconds: Number(finalized.timestamp),
  };
}

const released =
  "0x3bfce8de0db7450cc169b94323c210e69a36c6a4a58c9f5d96bec4973adce392";
const refunded =
  "0x7ca5472b7ea78c2c0141c5a12ee6d170cf4ce8ed06be3d22c8252ddfc7a6a2c4";
const owed =
  "0x7db67ca0eaf1eb1df6356349ae960f6d765d6ac9107e8ba57035a12bab0d5290";

/** Reads the original v5 disposition. A credit has no transferred principal yet. */
export async function observeBaseBullSettlement(
  ...args: Parameters<typeof observeSettlement>
) {
  return notYet(observeSettlement(...args));
}
async function observeSettlement(
  expected: BaseBullFundingTerms,
  agreementId: string,
  kind: "release" | "refund",
  transactionHash: string,
  rpc: BullBaseRpc,
) {
  const terms = checkedTerms(expected),
    tx = parseCheck(digest, transactionHash);
  requireMatch(
    /^[1-9]\d{0,77}$/.test(agreementId) && BigInt(agreementId) < 1n << 256n,
  );
  requireMatch(kind === "release" || kind === "refund");
  const proof = await finalizedReceipt(tx, rpc);
  if (!proof) return null;
  return observeSettlementFromProof(terms, agreementId, kind, tx, proof, rpc);
}
type FinalizedBullReceipt = NonNullable<Awaited<ReturnType<typeof finalizedReceipt>>>;
function sameTerminalReceipt(a: FinalizedBullReceipt["receipt"], b: FinalizedBullReceipt["receipt"]) {
  const logs = (receipt: FinalizedBullReceipt["receipt"]) => receipt.logs.map(l => ({
    address: l.address, topics: l.topics, data: l.data,
    transactionHash: l.transactionHash, blockHash: l.blockHash,
  }));
  return a.transactionHash === b.transactionHash && a.blockHash === b.blockHash &&
    a.blockNumber === b.blockNumber && a.transactionIndex === b.transactionIndex &&
    a.from === b.from && a.to === b.to && a.status === b.status &&
    JSON.stringify(logs(a)) === JSON.stringify(logs(b));
}
/** Pure event matching shared by the Attest and Unless readers. This does
 * not establish canonicality, contract state, chronology or any authority.
 * Call only with the result of an independently checked canonical receipt. */
export function matchBaseBullTerminalReceiptEvents(
  expected: BaseBullFundingTerms, agreementId: string, kind: "release" | "refund",
  receipt: FinalizedBullReceipt["receipt"],
) {
  const terms = checkedTerms(expected);
  requireMatch(/^[1-9]\d{0,77}$/.test(agreementId) && BigInt(agreementId) < 1n << 256n);
  requireMatch(kind === "release" || kind === "refund");
  const recipient = kind === "release" ? terms.payee : terms.payer;
  const terminalTopic = kind === "release" ? released : refunded;
  const recipientTopic = "0x" + word(recipient);
  const amountData = "0x" + word(terms.amount_micro);
  const events = receipt.logs.filter(
    (l) =>
      l.address === agreement &&
      (l.topics[0] === released || l.topics[0] === refunded),
  );
  requireMatch(events.length === 1);
  const [event] = events;
  requireMatch(
    event.topics.length === 3 &&
      event.topics[0] === terminalTopic &&
      event.topics[1] === "0x" + word(agreementId) &&
      event.topics[2] === recipientTopic &&
      event.data === amountData,
  );
  const payments = receipt.logs.filter(
    (l) => l.address === terms.token && l.topics[0] === transfer,
  );
  const credits = receipt.logs.filter(
    (l) => l.address === agreement && l.topics[0] === owed,
  );
  if (credits.length) {
    requireMatch(
      credits.length === 1 &&
        credits[0].topics.length === 3 &&
        credits[0].topics[1] === "0x" + word(terms.token) &&
        credits[0].topics[2] === recipientTopic &&
        credits[0].data === amountData &&
        payments.length === 0,
    );
  } else {
    requireMatch(
      payments.length === 1 &&
        payments[0].topics.length === 3 &&
        payments[0].topics[1] === "0x" + word(agreement) &&
        payments[0].topics[2] === recipientTopic &&
        payments[0].data === amountData,
    );
  }
  return { recipient, disposition: credits.length ? "credit" as const : "paid" as const };
}

async function observeSettlementFromProof(
  terms: BaseBullFundingTerms, agreementId: string, kind: "release" | "refund",
  tx: string, proof: FinalizedBullReceipt, rpc: BullBaseRpc,
) {
  const { receipt, block, finalized } = proof;
  // Same expiry chronology the discovery reader enforces: a release settles
  // at or before expiry, a refund only after it. A terminal block on the
  // wrong side is not paid/credit evidence for this agreement.
  requireMatch(
    kind === "release"
      ? block.timestamp <= BigInt(terms.expires_at_seconds)
      : block.timestamp > BigInt(terms.expires_at_seconds),
  );
  const { recipient, disposition } = matchBaseBullTerminalReceiptEvents(terms, agreementId, kind, receipt);
  await verifyAgreementState(
    terms,
    word(agreementId),
    kind === "release" ? "released" : "refunded",
    finalized.hash,
    rpc,
  );
  const evidence = {
    agreement_id: agreementId,
    transaction_hash: tx,
    block_hash: block.hash,
    block_number: Number(block.number),
    kind,
    recipient,
    amount_micro: terms.amount_micro,
    token: terms.token,
    contract: terms.contract,
  };
  return disposition === "credit"
    ? {
        type: "credit" as const,
        receipt: evidence,
        transaction_index: Number(receipt.transactionIndex),
      }
    : { type: "paid" as const, receipt: evidence };
}

export type BaseBullCredit = Extract<
  NonNullable<Awaited<ReturnType<typeof observeBaseBullSettlement>>>,
  { type: "credit" }
>;

/** Existing direct-payment callers get a receipt only after a transfer. */
export async function verifyBaseBullSettlement(
  ...args: Parameters<typeof observeBaseBullSettlement>
) {
  const disposition = await observeBaseBullSettlement(...args);
  return disposition?.type === "paid" ? disposition.receipt : null;
}

const claimed =
  "0xf7a40077ff7a04c7e61f6f26fb13774259ddf1b6bce9ecf26a8276cdd3992683";
const positionedLog = logSchema.extend({
  blockNumber: quantity,
  transactionIndex: quantity,
});
const claimTransaction = z.object({
  hash: digest,
  blockHash: digest,
  from: address,
  to: address,
  input: z.string().toLowerCase(),
  value: quantity,
});

/** v5 pools owed[asset][beneficiary]. Claim events name the destination, including
 * alternate wallets. An intervening USDC claim can hide the owner of an earlier
 * withdrawal. Leave such history unresolved rather than attributing a later refill. */
export async function verifyBaseBullCreditClaim(
  terms: BaseBullFundingTerms,
  original: BaseBullCredit,
  claimHash: string,
  expectedDestination: string,
  rpc: BullBaseRpc,
) {
  return notYet(verifyBaseBullCreditClaimEvidence(original, claimHash, expectedDestination, rpc,
    () => observeSettlement(terms, original.receipt.agreement_id,
      original.receipt.kind, original.receipt.transaction_hash, rpc), false));
}

/** Host-only observation adapter: the caller must independently reconstruct
 * the original deferred disposition using its own verified condition semantics.
 * This shares the existing exact direct claim matcher, adds exclusive historical
 * pool evidence, and grants no signing, serving or settlement authority. */
export async function verifyBaseBullExclusiveCreditClaim(
  original: BaseBullCredit, claimHash: string, expectedDestination: string,
  rpc: BullBaseRpc, reobserve: () => Promise<BaseBullCredit | null>,
) {
  return notYet(verifyBaseBullCreditClaimEvidence(original, claimHash, expectedDestination,
    rpc, reobserve, true));
}

/** A null re-observation is the original not observed yet (a lagging
 * finalized view), so the claim is not yet either. Only a non-null
 * re-observation can contradict the original. */
async function verifyBaseBullCreditClaimEvidence(
  original: BaseBullCredit, claimHash: string, expectedDestination: string,
  rpc: BullBaseRpc, reobserve: () => Promise<Awaited<ReturnType<typeof observeSettlement>>>,
  exclusive: boolean,
) {
  const credit = original.receipt;
  const tx = parseCheck(digest, claimHash);
  const destination = parseCheck(address, expectedDestination);
  requireMatch(
    tx !== credit.transaction_hash && destination !== "0x" + "0".repeat(40),
  );
  const proof = await finalizedReceipt(tx, rpc);
  if (!proof) return null;
  const { receipt, block } = proof;
  const refreshed = await reobserve();
  if (!refreshed) return null;
  requireMatch(
    refreshed.type === "credit" &&
      refreshed.receipt.block_hash === credit.block_hash &&
      refreshed.receipt.block_number === credit.block_number &&
      refreshed.transaction_index === original.transaction_index &&
      refreshed.receipt.recipient === credit.recipient &&
      refreshed.receipt.amount_micro === credit.amount_micro &&
      refreshed.receipt.token === credit.token &&
      refreshed.receipt.contract === credit.contract,
  );
  if (exclusive) requireMatch(hash(refreshed) === hash(original));
  const firstBlock = BigInt(credit.block_number),
    firstIndex = BigInt(original.transaction_index);
  requireMatch(
    block.number > firstBlock ||
      (block.number === firstBlock && receipt.transactionIndex > firstIndex),
  );
  const owner = credit.recipient;
  const rawInput = await rpc("eth_getTransactionByHash", [tx]);
  const input = nodeReply(claimTransaction, rawInput);
  let poolAnchors: Awaited<ReturnType<typeof hasExclusiveClaimPool>> = null;
  if (exclusive) {
    const positioned = nodeReply(claimTransaction.extend({ blockNumber: quantity, transactionIndex: quantity }), rawInput);
    requireMatch(positioned.blockNumber === block.number && positioned.transactionIndex === receipt.transactionIndex);
    // Check the actual pool before interpreting an aggregate claim as one
    // original's transfer. A competing credit is a hold, not an error that
    // permits a replacement or an allocation by equal amounts.
    poolAnchors = await hasExclusiveClaimPool(original, proof, rpc);
    if (!poolAnchors) return null;
  }
  const asset = word(credit.token);
  requireMatch(
    receipt.from === owner &&
      input.from === owner &&
      input.to === agreement &&
      input.hash === tx &&
      input.blockHash === block.hash &&
      input.value === 0n &&
      ((destination === owner && input.input === "0x1e83409a" + asset) ||
        input.input === "0x34a1ca89" + asset + word(destination)),
  );
  const claims = receipt.logs.filter(
    (log) => log.address === agreement && log.topics[0] === claimed,
  );
  const transfers = receipt.logs.filter(
    (log) => log.address === credit.token && log.topics[0] === transfer,
  );
  const amount = "0x" + word(credit.amount_micro);
  const to = "0x" + word(destination);
  requireMatch(
    claims.length === 1 &&
      claims[0].topics.length === 3 &&
      claims[0].topics[1] === "0x" + asset &&
      claims[0].topics[2] === to &&
      claims[0].data === amount &&
      transfers.length === 1 &&
      transfers[0].topics.length === 3 &&
      transfers[0].topics[1] === "0x" + word(agreement) &&
      transfers[0].topics[2] === to &&
      transfers[0].data === amount,
  );
  const history = exclusive
    ? await boundedClaimHistory([claimed, "0x" + asset], firstBlock, block.number, rpc)
    : await chunkedClaimHistory([claimed, "0x" + asset], firstBlock, block.number, rpc);
  if (!history) return null;
  const interval = history.filter((log) => {
    requireMatch(
      log.address === agreement &&
        log.topics[0] === claimed &&
        log.topics[1] === "0x" + asset &&
        log.blockNumber >= firstBlock &&
        log.blockNumber <= block.number,
    );
    return (
      (log.blockNumber > firstBlock || log.transactionIndex >= firstIndex) &&
      (log.blockNumber < block.number ||
        log.transactionIndex <= receipt.transactionIndex)
    );
  });
  if (interval.length !== 1) return null;
  const [last] = interval;
  requireMatch(
    last.transactionHash === tx &&
      last.blockHash === block.hash &&
      last.blockNumber === block.number &&
      last.transactionIndex === receipt.transactionIndex &&
      last.topics.length === 3 &&
      last.topics[2] === to &&
      last.data === amount,
  );
  if (exclusive) {
    // Revalidate the original condition-specific proof and the canonical
    // claim/finality anchors after the historical queries. No stale result
    // may be used as a new financial instruction.
    const again = await reobserve();
    if (!again) return null;
    requireMatch(hash(again) === hash(original));
    const current = nodeReply(headerSchema, await rpc("eth_getBlockByNumber", ["finalized", false]));
    if (current.number < proof.finalized.number) return null;
    requireMatch(poolAnchors && current.number <= BigInt(Number.MAX_SAFE_INTEGER) &&
      proof.finalized.number <= BigInt(Number.MAX_SAFE_INTEGER) &&
      current.timestamp >= proof.finalized.timestamp &&
      (current.number !== proof.finalized.number ||
        (current.hash === proof.finalized.hash && current.timestamp === proof.finalized.timestamp)) &&
      (await blockAt(poolAnchors.preceding.number, rpc)).hash === poolAnchors.preceding.hash &&
      (await blockAt(poolAnchors.originalBlock.number, rpc)).hash === poolAnchors.originalBlock.hash &&
      (await blockAt(proof.finalized.number, rpc)).hash === proof.finalized.hash &&
      (await blockAt(block.number, rpc)).hash === block.hash);
  }
  return {
    ...credit,
    recipient: destination,
    transaction_hash: tx,
    block_hash: block.hash,
    block_number: Number(block.number),
    ...(exclusive ? {
      transaction_index: Number(receipt.transactionIndex),
      finalized_block_number: Number(proof.finalized.number),
      finalized_block_hash: proof.finalized.hash,
    } : {}),
  };
}

const owedGetter = new Interface(["function owed(address asset,address owner) view returns(uint256)"]);

/** Bounded post-disposition history. Unlike the existing pre-claim scan
 * from the pinned deployment, this requires a canonical zero pool at the
 * preceding block. Same-block claim and overlong/ambiguous histories hold.
 * No caller-provided deployment origin or mutable qualification override. */
async function boundedClaimHistory(topics: string[], first: bigint, last: bigint, rpc: BullBaseRpc) {
  if (first < 0n || last < first || last - first + 1n > creditHistoryMaxBlocks) return null;
  const logs: z.infer<typeof positionedLog>[] = [];
  // No per-page .max(): an overlong page must reach the accumulation
  // check below and hold (null), not fail parse as an evidence mismatch.
  const parse = z.array(positionedLog);
  for (let from = first; from <= last; from += creditHistoryChunk) {
    const to = from + creditHistoryChunk - 1n < last ? from + creditHistoryChunk - 1n : last;
    const page = nodeReply(parse, await rpc("eth_getLogs", [{
      address: agreement, topics, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16),
    }]));
    if (logs.length + page.length > creditHistoryMaxLogs) return null;
    requireMatch(page.every(log => log.address === agreement && log.blockNumber >= from &&
      log.blockNumber <= to && topics.every((topic, i) => log.topics[i] === topic)));
    logs.push(...page);
  }
  return logs;
}

/** Non-exclusive claim history. A beneficiary may claim long after the
 * credit, so unlike boundedClaimHistory there is no total range cap; the
 * scan is still chunked because hosted RPCs reject wide eth_getLogs
 * ranges, and an overlong history holds (null) like the bounded scan. */
async function chunkedClaimHistory(topics: string[], first: bigint, last: bigint, rpc: BullBaseRpc) {
  if (first < 0n || last < first) return null;
  const logs: z.infer<typeof positionedLog>[] = [];
  for (let from = first; from <= last; from += creditHistoryChunk) {
    const to = from + creditHistoryChunk - 1n < last ? from + creditHistoryChunk - 1n : last;
    const page = nodeReply(z.array(positionedLog), await rpc("eth_getLogs", [{
      address: agreement, topics, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16),
    }]));
    if (logs.length + page.length > creditHistoryMaxLogs) return null;
    requireMatch(page.every(log => log.address === agreement && log.blockNumber >= from &&
      log.blockNumber <= to && topics.every((topic, i) => log.topics[i] === topic)));
    logs.push(...page);
  }
  return logs;
}

async function hasExclusiveClaimPool(original: BaseBullCredit, proof: FinalizedBullReceipt, rpc: BullBaseRpc) {
  const credit = original.receipt, first = BigInt(credit.block_number), last = proof.block.number;
  if (first <= 0n || last <= first || last - first + 1n > creditHistoryMaxBlocks) return null;
  const preceding = await blockAt(first - 1n, rpc), originalBlock = await blockAt(first, rpc);
  requireMatch(originalBlock.hash === credit.block_hash && preceding.timestamp <= originalBlock.timestamp &&
    originalBlock.timestamp <= proof.block.timestamp);
  const data = owedGetter.encodeFunctionData("owed", [credit.token, credit.recipient]);
  const read = async (b: Awaited<ReturnType<typeof blockAt>>) => {
    const raw = await rpc("eth_call", [{to: agreement, data}, {blockHash:b.hash, requireCanonical:true}]);
    requireMatch(typeof raw === "string" && /^0x[0-9a-fA-F]{64}$/.test(raw));
    return BigInt(raw);
  };
  if (await read(preceding) !== 0n || await read(originalBlock) !== BigInt(credit.amount_micro) ||
    await read(proof.block) !== 0n) return null;
  const asset = "0x" + word(credit.token), owner = "0x" + word(credit.recipient);
  const credits = await boundedClaimHistory([owed, asset, owner], first, last, rpc);
  if (!credits || credits.length !== 1) return null;
  const [event] = credits;
  requireMatch(event.topics.length === 3 && event.transactionHash === credit.transaction_hash &&
    event.blockHash === credit.block_hash && event.blockNumber === first &&
    event.transactionIndex === BigInt(original.transaction_index) &&
    event.data === "0x" + word(credit.amount_micro));
  requireMatch((await blockAt(preceding.number, rpc)).hash === preceding.hash &&
    (await blockAt(originalBlock.number, rpc)).hash === originalBlock.hash &&
    (await blockAt(last, rpc)).hash === proof.block.hash);
  return { preceding, originalBlock };
}

/** Capture the latest block only after the exact accepted revision is durable.
 * Reconciliation verifies this block is still canonical before crediting the workflow. */
export async function baseBullReviewCheckpoint(rpc: BullBaseRpc) {
  requireMatch(nodeReply(quantity, await rpc("eth_chainId", [])) === 8453n);
  const block = nodeReply(
    headerSchema,
    await rpc("eth_getBlockByNumber", ["latest", false]),
  );
  requireMatch(block.number <= BigInt(Number.MAX_SAFE_INTEGER));
  return { block_hash: block.hash, block_number: Number(block.number) };
}

type ReviewCheckpoint = Awaited<ReturnType<typeof baseBullReviewCheckpoint>>;
async function blockAt(number: bigint, rpc: BullBaseRpc) {
  requireMatch(typeof rpc === "function");
  const block = nodeReply(
    headerSchema,
    await rpc("eth_getBlockByNumber", ["0x" + number.toString(16), false]),
  );
  requireMatch(block.number === number);
  return block;
}

/** Locate a candidate transition block in monotonic verified agreement state.
 * 0=open, 1=released, 2=refunded. This is search only, not settlement proof.
 * Callers still verify the canonical block, condition and exact receipt. */
export async function findBaseBullTerminalBlock(
  first: bigint, last: bigint, status: number,
  statusAt: (block: Awaited<ReturnType<typeof blockAt>>) => Promise<number>,
  rpc: BullBaseRpc,
) {
  requireMatch(first >= 0n && first <= last && last <= BigInt(Number.MAX_SAFE_INTEGER) &&
    (status === 1 || status === 2));
  let start = first, end = last;
  while (start < end) {
    const middle = (start + end) / 2n;
    const state = await statusAt(await blockAt(middle, rpc));
    requireMatch(state === 0 || state === status);
    if (state === 0) start = middle + 1n;
    else end = middle;
  }
  return blockAt(start, rpc);
}

/** Search monotonic v5 state by block, then query logs for exactly one block.
 * The execution node needs historical state for the original funding interval. */
export async function discoverBaseBullSettlement(
  expected: BaseBullFundingTerms, fundingTx: string, rpc: BullBaseRpc,
  checkpoint?: ReviewCheckpoint | null,
) {
  const found = await notYet(discoverSettlement(expected, fundingTx, rpc, checkpoint));
  if (!found) return null;
  const { trace_provenance: _trace, ...direct } = found;
  return direct;
}
/** Opt-in archival observation only, not mounted into the existing journal or
 * credit claim verifier. The host selects an independent trusted replay RPC;
 * a distinct function reference alone does not prove node independence. */
export async function discoverBaseBullIndirectSettlement(
  expected: BaseBullFundingTerms, fundingTx: string, rpc: BullBaseRpc,
  traceRpc: BullBaseRpc, checkpoint?: ReviewCheckpoint | null,
) {
  requireMatch(rpc !== traceRpc);
  const archival: BullBaseRpc = async (method, params) => {
    try { return await traceRpc(method, params); }
    catch { throw new DomainError("BULL_BASE_TRACE_UNAVAILABLE", 503, true); }
  };
  const found = await notYet(discoverSettlement(expected, fundingTx, rpc, checkpoint, archival));
  if (!found) return null;
  requireMatch(found.trace_provenance);
  return { ...found, trace_provenance: found.trace_provenance,
    observation_only: true as const, credit_claim_qualified: false as const,
    authorized_to_spend: false as const };
}
async function discoverSettlement(
  expected: BaseBullFundingTerms, fundingTx: string, rpc: BullBaseRpc,
  checkpoint?: ReviewCheckpoint | null, traceRpc?: BullBaseRpc,
) {
  const original = await readOriginalLock(expected, fundingTx, rpc);
  if (!original) return null;
  const { terms, id, lock, finalized } = original;
  const fields = [
    terms.payer,
    terms.payee,
    terms.token,
    terms.amount_micro,
    terms.expires_at_seconds,
  ];
  const prefix = "0x" + fields.map(word).join("");
  const encoded = [1, 2, 3].map(
    (code) => prefix + word(code) + terms.terms_hash.slice(2),
  );
  const statusAt = async (blockHash: string) => {
    const response = await rpc("eth_call", [
      { to: agreement, data: "0xd5a7420d" + id },
      { blockHash, requireCanonical: true },
    ]);
    const index =
      typeof response === "string"
        ? encoded.indexOf(response.toLowerCase())
        : -1;
    requireMatch(index >= 0);
    return index;
  };
  const status = await statusAt(finalized.hash);
  if (!status) return null;
  const block = await findBaseBullTerminalBlock(original.block.number, finalized.number,
    status, b => statusAt(b.hash), rpc);
  const start = block.number;
  const kind = status === 1 ? "release" : "refund";
  requireMatch(
    kind === "release"
      ? block.timestamp <= BigInt(terms.expires_at_seconds)
      : block.timestamp > BigInt(terms.expires_at_seconds),
  );
  const eventTopic = kind === "release" ? released : refunded;
  const logs = nodeReply(
    z.array(positionedLog).length(1),
    await rpc("eth_getLogs", [
      {
        address: agreement,
        blockHash: block.hash,
        topics: [eventTopic, "0x" + id],
      },
    ]),
  );
  const [event] = logs;
  const beneficiary = kind === "release" ? terms.payee : terms.payer;
  requireMatch(
    event.address === agreement &&
      event.blockHash === block.hash &&
      event.blockNumber === start &&
      event.topics.length === 3 &&
      event.topics[0] === eventTopic &&
      event.topics[1] === "0x" + id &&
      event.topics[2] === "0x" + word(beneficiary) &&
      event.data === "0x" + word(terms.amount_micro) &&
      (start > original.block.number ||
        event.transactionIndex > original.fundingIndex),
  );
  const tx = event.transactionHash;
  let observed = traceRpc ? null : await observeSettlement(
    terms, lock.agreement_id, kind, tx, rpc,
  );
  if (!traceRpc && !observed) return null;
  const raw = nodeReply(
    claimTransaction.extend({
      blockNumber: quantity,
      transactionIndex: quantity,
    }),
    await rpc("eth_getTransactionByHash", [tx]),
  );
  const verifiedReceipt = nodeReply(
    receiptSchema,
    await rpc("eth_getTransactionReceipt", [tx]),
  );
  requireMatch(
    raw.hash === tx &&
      raw.blockHash === block.hash &&
      raw.blockNumber === start &&
      raw.from === verifiedReceipt.from &&
      raw.value === 0n &&
      raw.transactionIndex === event.transactionIndex &&
      verifiedReceipt.transactionIndex === event.transactionIndex &&
      verifiedReceipt.blockHash === block.hash &&
      verifiedReceipt.transactionHash === tx &&
      block.timestamp <= BigInt(Number.MAX_SAFE_INTEGER),
  );
  const expectedInput = (kind === "release" ? "0x37bdc99b" : "0x278ecde1") + id;
  let trace_provenance: ReturnType<typeof matchBaseBullIndirectTrace> | undefined;
  if (traceRpc) {
    if (raw.to === agreement) return null;
    requireMatch(raw.to === verifiedReceipt.to && raw.blockNumber === verifiedReceipt.blockNumber);
    const canonical = await finalizedReceiptAt(tx, rpc, raw.to);
    const replay = await finalizedReceiptAt(tx, traceRpc, raw.to);
    if (!canonical || !replay) return null;
    requireMatch(sameTerminalReceipt(canonical.receipt, verifiedReceipt) &&
      sameTerminalReceipt(canonical.receipt, replay.receipt) &&
      canonical.block.hash === block.hash &&
      canonical.block.timestamp === block.timestamp &&
      replay.block.timestamp === block.timestamp);
    const trace = await traceRpc("debug_traceTransaction", [tx, {
      tracer: "callTracer", timeout: "5s",
      tracerConfig: { onlyTopCall: false, withLog: true },
    }]);
    if (trace === null) return null;
    trace_provenance = matchBaseBullIndirectTrace(trace, {
      transaction_hash: tx, block_hash: block.hash,
      outer_from: raw.from, outer_to: raw.to, outer_input: raw.input,
      agreement, token: terms.token, expected_input: expectedInput,
      terminal_topic: eventTopic, credit_topic: owed, transfer_topic: transfer,
      logs: canonical.receipt.logs,
    });
    const after = await finalizedReceiptAt(tx, rpc, raw.to);
    const replayAfter = await finalizedReceiptAt(tx, traceRpc, raw.to);
    if (!after || !replayAfter) return null;
    requireMatch(sameTerminalReceipt(canonical.receipt, after.receipt) &&
      sameTerminalReceipt(canonical.receipt, replayAfter.receipt) &&
      after.block.timestamp === block.timestamp &&
      replayAfter.block.timestamp === block.timestamp);
    observed = await observeSettlementFromProof(terms, lock.agreement_id, kind, tx, after, rpc);
  } else {
    requireMatch(raw.to === agreement && raw.input === expectedInput);
  }
  requireMatch(observed && observed.receipt.block_hash === block.hash &&
    observed.receipt.block_number === Number(start));
  // A reorged or absent review checkpoint cannot unlock the delivered bytes.
  let priorReview = false;
  if (
    kind === "release" &&
    checkpoint &&
    checkpoint.block_number < Number(start)
  ) {
    priorReview =
      (await blockAt(BigInt(checkpoint.block_number), rpc)).hash ===
      checkpoint.block_hash;
  }
  return {
    lock,
    observed,
    priorReview,
    caller: trace_provenance?.internal_caller ?? raw.from,
    transaction_index: Number(raw.transactionIndex),
    block_timestamp_seconds: Number(block.timestamp),
    ...(trace_provenance ? { trace_provenance } : {}),
  };
}

/** Bounded, conservative history proof for the FIRST deferred credit to this
 * asset/beneficiary at the pinned v5 deployment. Credit is pooled; the claim
 * event identifies a destination, not necessarily the beneficiary. Refuse
 * all other matching credits and any later claim of the asset, even unrelated
 * ones. Missing/unavailable or over-limit history is never exclusivity.
 *
 * This is a finalized snapshot, not an inclusion-time pool guarantee or
 * authorization to sign/broadcast. The deployment start and event topics are
 * the existing pinned v5 identities, not caller-provided search bounds.
 */
const baseV5DeploymentBlock = 64410952n;
const creditHistoryChunk = 2048n;
const creditHistoryMaxBlocks = 131072n;
const creditHistoryMaxLogs = 2048;
export async function observeBaseBullExclusiveCreditHistory(
  ...args: Parameters<typeof exclusiveCreditHistory>
) {
  return notYet(exclusiveCreditHistory(...args));
}
async function exclusiveCreditHistory(
  terms: BaseBullFundingTerms,
  original: BaseBullCredit,
  rpc: BullBaseRpc,
  checkpoints?: SqlLike,
) {
  const credit = original.receipt;
  const refreshed = await observeSettlement(
    terms, credit.agreement_id, credit.kind, credit.transaction_hash, rpc,
  );
  if (!refreshed || refreshed.type !== "credit") return null;
  requireMatch(
    refreshed.receipt.block_hash === credit.block_hash &&
    refreshed.receipt.block_number === credit.block_number &&
    refreshed.receipt.transaction_hash === credit.transaction_hash &&
    refreshed.receipt.agreement_id === credit.agreement_id &&
    refreshed.receipt.kind === credit.kind &&
    refreshed.receipt.recipient === credit.recipient &&
    refreshed.receipt.amount_micro === credit.amount_micro &&
    refreshed.receipt.token === credit.token &&
    refreshed.receipt.contract === credit.contract &&
    refreshed.transaction_index === original.transaction_index,
  );
  const finalized = nodeReply(headerSchema, await rpc("eth_getBlockByNumber", ["finalized", false]));
  const first = BigInt(credit.block_number);
  const index = BigInt(original.transaction_index);
  if (first < baseV5DeploymentBlock || first > finalized.number ||
    finalized.number > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const blockHex = (n: bigint) => "0x" + n.toString(16);
  // This key comes from independently re-observed evidence. Cursors never come
  // from an applicant, a wallet request or the RPC provider.
  const key = hash(refreshed);
  let startBlock = baseV5DeploymentBlock;
  type Checkpoint = { through_block: number; block_hash: string };
  let saved: Checkpoint | undefined;
  if (checkpoints) {
    checkpoints.exec(`CREATE TABLE IF NOT EXISTS bull_credit_history_v1 (
      credit_key TEXT PRIMARY KEY, through_block INTEGER NOT NULL, block_hash TEXT NOT NULL)`);
    [saved] = rows<Checkpoint>(checkpoints,
      "SELECT through_block, block_hash FROM bull_credit_history_v1 WHERE credit_key=?", key);
    if (saved) {
      requireMatch(Number.isSafeInteger(saved.through_block) &&
        BigInt(saved.through_block) >= baseV5DeploymentBlock &&
        BigInt(saved.through_block) <= finalized.number &&
        (await blockAt(BigInt(saved.through_block), rpc)).hash === saved.block_hash);
      startBlock = BigInt(saved.through_block) + 1n;
    }
  }
  const lastInWindow = startBlock + creditHistoryMaxBlocks - 1n;
  if (!checkpoints && lastInWindow < finalized.number) return null;
  const endBlock = lastInWindow < finalized.number ? lastInWindow : finalized.number;
  const anchor = endBlock === finalized.number ? finalized : await blockAt(endBlock, rpc);
  const asset = "0x" + word(credit.token), beneficiary = "0x" + word(credit.recipient);
  // No per-page .max(): an overlong page must reach the scannedLogs
  // check below and hold (null), not fail parse as an evidence mismatch.
  const positioned = z.array(positionedLog);
  // A checkpoint at or beyond the original receipt exists only after that
  // complete prefix contained exactly one matching original credit.
  let creditMatches = startBlock > first ? 1 : 0;
  let scannedLogs = 0;
  for (let from = startBlock; from <= endBlock; from += creditHistoryChunk) {
    const to = from + creditHistoryChunk - 1n < endBlock
      ? from + creditHistoryChunk - 1n : endBlock;
    const scan = async (topics: string[], start: bigint) => {
      const logs = nodeReply(positioned, await rpc("eth_getLogs", [{
        address: agreement, topics, fromBlock: blockHex(start), toBlock: blockHex(to),
      }]));
      scannedLogs += logs.length;
      if (scannedLogs > creditHistoryMaxLogs) return null;
      requireMatch(logs.every(log => log.address === agreement &&
        log.blockNumber >= start && log.blockNumber <= to &&
        topics.every((topic, i) => log.topics[i] === topic)));
      return logs;
    };
    const credits = await scan([owed, asset, beneficiary], from);
    if (!credits) return null;
    for (const log of credits) {
      if (++creditMatches !== 1 || log.topics.length !== 3 ||
        log.transactionHash !== credit.transaction_hash ||
        log.blockHash !== credit.block_hash || log.blockNumber !== first ||
        log.transactionIndex !== index || log.data !== "0x" + word(credit.amount_micro)) return null;
    }
    if (to >= first) {
      const claims = await scan([claimed, asset], from < first ? first : from);
      if (!claims || claims.some(log => log.blockNumber > first ||
        (log.blockNumber === first && log.transactionIndex >= index))) return null;
    }
  }
  if (creditMatches !== (endBlock >= first ? 1 : 0)) return null;
  const canonical = await blockAt(endBlock, rpc);
  requireMatch(canonical.hash === anchor.hash && canonical.timestamp === anchor.timestamp);
  if (saved && startBlock <= endBlock) {
    requireMatch((await blockAt(BigInt(saved.through_block), rpc)).hash === saved.block_hash);
  }
  if (checkpoints && startBlock <= endBlock) {
    // A delayed worker cannot replace a newer, already verified cursor.
    checkpoints.exec(`INSERT INTO bull_credit_history_v1(credit_key,through_block,block_hash)
      VALUES(?,?,?) ON CONFLICT(credit_key) DO UPDATE SET
      through_block=excluded.through_block, block_hash=excluded.block_hash
      WHERE bull_credit_history_v1.through_block < excluded.through_block`,
      key, Number(endBlock), canonical.hash);
  }
  if (endBlock < finalized.number) throw new DomainError("BULL_CREDIT_HISTORY_CATCHING_UP", 503, true);
  return {
    credit_transaction_hash: credit.transaction_hash,
    agreement_id: credit.agreement_id,
    beneficiary: credit.recipient,
    asset: credit.token,
    amount_micro: credit.amount_micro,
    finalized_block_number: Number(finalized.number),
    finalized_block_hash: finalized.hash,
  };
}
