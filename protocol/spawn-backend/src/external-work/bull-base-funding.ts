import { z } from "zod";
import { assert } from "../common";
import { bullHireChains } from "./bull-hire";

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

function checkedTerms(expected: BaseBullFundingTerms) {
  const terms = termsSchema.parse(expected);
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

async function finalizedReceipt(tx: string, rpc: BullBaseRpc) {
  requireMatch(quantity.parse(await rpc("eth_chainId", [])) === 8453n);
  const rawReceipt = await rpc("eth_getTransactionReceipt", [tx]);
  if (rawReceipt === null) return null;
  const receipt = receiptSchema.parse(rawReceipt);
  requireMatch(receipt.transactionHash === tx);
  const finalized = headerSchema.parse(
    await rpc("eth_getBlockByNumber", ["finalized", false]),
  );
  if (receipt.blockNumber > finalized.number) return null;

  const block = canonicalSchema.parse(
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
      receipt.to === agreement,
  );
  requireMatch(
    receipt.logs.every(
      (log) => log.transactionHash === tx && log.blockHash === block.hash,
    ),
  );
  return { receipt, block, finalized };
}

type AgreementState = "open" | "expired_open" | "released" | "refunded";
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
  const code = { open: 1, expired_open: 1, released: 2, refunded: 3 }[status];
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
  if (status === "open" || status === "released") {
    const attestation = await call("0x1845a4af" + id + word(0));
    requireMatch(attestation === "0x" + word(status === "released" ? 1 : 0));
  }
}

/**
 * Re-read a recorded original transaction. Only a direct payer -> Bull v5
 * arbiter escrow in Base USDC is eligible. No provider response is accepted.
 * null means the transaction does not yet have a canonical finalized receipt.
 */
export async function verifyBaseBullFunding(
  expected: BaseBullFundingTerms,
  transactionHash: string,
  rpc: BullBaseRpc,
  mode: "admit" | "recover_expired_open" = "admit",
) {
  const terms = checkedTerms(expected),
    tx = digest.parse(transactionHash);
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

  // Late observation must still recover the original lock for refund. Use a
  // finalized post-expiry view for that purpose, never for work admission.
  if (mode === "recover_expired_open") {
    if (finalized.timestamp <= BigInt(terms.expires_at_seconds)) return null;
    await verifyAgreementState(terms, id, "expired_open", finalized.hash, rpc);
  } else {
    requireMatch(mode === "admit");
    const head = headerSchema.parse(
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
  return {
    agreement_id: BigInt("0x" + id).toString(),
    transaction_hash: tx,
    block_hash: block.hash,
    block_number: Number(block.number),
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
  expected: BaseBullFundingTerms,
  agreementId: string,
  kind: "release" | "refund",
  transactionHash: string,
  rpc: BullBaseRpc,
) {
  const terms = checkedTerms(expected),
    tx = digest.parse(transactionHash);
  requireMatch(
    /^[1-9]\d{0,77}$/.test(agreementId) && BigInt(agreementId) < 1n << 256n,
  );
  requireMatch(kind === "release" || kind === "refund");
  const proof = await finalizedReceipt(tx, rpc);
  if (!proof) return null;
  const { receipt, block, finalized } = proof;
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
  return credits.length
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
  const credit = original.receipt;
  const tx = digest.parse(claimHash);
  const destination = address.parse(expectedDestination);
  requireMatch(
    tx !== credit.transaction_hash && destination !== "0x" + "0".repeat(40),
  );
  const proof = await finalizedReceipt(tx, rpc);
  if (!proof) return null;
  const { receipt, block } = proof;
  const refreshed = await observeBaseBullSettlement(
    terms,
    credit.agreement_id,
    credit.kind,
    credit.transaction_hash,
    rpc,
  );
  requireMatch(
    refreshed?.type === "credit" &&
      refreshed.receipt.block_hash === credit.block_hash &&
      refreshed.receipt.block_number === credit.block_number &&
      refreshed.transaction_index === original.transaction_index &&
      refreshed.receipt.recipient === credit.recipient &&
      refreshed.receipt.amount_micro === credit.amount_micro &&
      refreshed.receipt.token === credit.token &&
      refreshed.receipt.contract === credit.contract,
  );
  const firstBlock = BigInt(credit.block_number),
    firstIndex = BigInt(original.transaction_index);
  requireMatch(
    block.number > firstBlock ||
      (block.number === firstBlock && receipt.transactionIndex > firstIndex),
  );
  const owner = credit.recipient;
  const input = claimTransaction.parse(
    await rpc("eth_getTransactionByHash", [tx]),
  );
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
  const history = z.array(positionedLog).parse(
    await rpc("eth_getLogs", [
      {
        address: agreement,
        topics: [claimed, "0x" + asset],
        fromBlock: "0x" + firstBlock.toString(16),
        toBlock: "0x" + block.number.toString(16),
      },
    ]),
  );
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
  return {
    ...credit,
    recipient: destination,
    transaction_hash: tx,
    block_hash: block.hash,
    block_number: Number(block.number),
  };
}
