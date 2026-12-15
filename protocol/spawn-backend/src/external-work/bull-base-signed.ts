import { AbiCoder, Interface } from "ethers/abi";
import { getBytes } from "ethers/utils";
import { keccak256 } from "ethers/crypto";
import { verifyMessage } from "ethers/hash";
import { Transaction } from "ethers/transaction";
import { assert } from "../common";
import { bullHireChains } from "./bull-hire";
import type { BaseBullFundingTerms } from "./bull-base-funding";

const base = bullHireChains.base;
// Bull v5 immutable feeSigner, verified against its constructor and feeSigner() at finality.
export const BULL_BASE_FEE_SIGNER =
  "0x585770c10434fa6d434b6b27316354f9d1688bd0";
const condition = "tuple(uint8 kind,address target,bytes data,uint256 value)";
const params = `tuple(address payee,address asset,uint256 amount,uint64 expiry,bytes32 termsHash,${condition}[] conditions)`;
const abi = new Interface([
  `function createAgreement(${params} p,tuple(uint256 feeWei,uint64 expiry,bytes sig) q) payable`,
  "function approve(address spender,uint256 amount)",
]);
const coder = AbiCoder.defaultAbiCoder();
const addr = /^0x[0-9a-f]{40}$/;
const uint = /^(0|[1-9][0-9]{0,77})$/;

export type BullSigningTerms = BaseBullFundingTerms & {
  max_protocol_fee_wei: string;
  max_gas_cost_wei: string;
  fee_quote?: BullFeeQuote;
};
export type BullBuyerStep = "approve" | "fund";
export interface BullFeeQuote {
  fee_wei: string;
  expires_at_seconds: number;
  signature: string;
}
export interface BullBaseGas {
  nonce: number;
  gas_limit: string;
  max_fee_per_gas_wei: string;
  max_priority_fee_per_gas_wei: string;
}

function check(ok: unknown): asserts ok {
  assert(ok, "BULL_BASE_SIGNING_MISMATCH", 409);
}
function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}
function amount(v: string) {
  check(typeof v === "string" && uint.test(v));
  const n = BigInt(v);
  check(n < 1n << 256n);
  return n;
}
function expiry(n: number) {
  check(Number.isSafeInteger(n) && n > 0);
  return n;
}
function checked(t: BullSigningTerms) {
  check(isObject(t));
  const parties = [t.payer, t.payee, t.arbiter];
  check(
    t.chain === "base" &&
      t.contract === base.agreement &&
      t.token === base.token &&
      parties.every(
        (a) =>
          typeof a === "string" &&
          addr.test(a) &&
          BigInt(a) !== 0n &&
          a !== t.contract &&
          a !== t.token,
      ) &&
      new Set(parties).size === 3 &&
      typeof t.terms_hash === "string" &&
      /^0x[0-9a-f]{64}$/.test(t.terms_hash) &&
      amount(t.amount_micro) > 0n,
  );
  expiry(t.expires_at_seconds);
  amount(t.max_protocol_fee_wei);
  amount(t.max_gas_cost_wei);
}

function ownData(obj: unknown, key: PropertyKey): unknown {
  check(obj !== null && typeof obj === "object");
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    check(false);
  }
  check(desc !== undefined && desc.enumerable === true && "value" in desc);
  return desc.value;
}

function snapshotFeeQuote(q: unknown): BullFeeQuote {
  check(isObject(q));
  return {
    fee_wei: ownData(q, "fee_wei") as string,
    expires_at_seconds: ownData(q, "expires_at_seconds") as number,
    signature: ownData(q, "signature") as string,
  };
}

function fundingCall(
  t: BullSigningTerms,
  q: BullFeeQuote,
  feeSigner: string,
  now: number,
) {
  const safeQ = snapshotFeeQuote(q);
  const fee = amount(safeQ.fee_wei);
  check(
    expiry(safeQ.expires_at_seconds) > now &&
      fee <= amount(t.max_protocol_fee_wei) &&
      fee <= 500000000000000000n &&
      typeof feeSigner === "string" &&
      addr.test(feeSigner) &&
      BigInt(feeSigner) !== 0n &&
      typeof safeQ.signature === "string" &&
      /^0x[0-9a-fA-F]{130}$/.test(safeQ.signature),
  );
  if (t.fee_quote !== undefined) {
    const pinnedQ = snapshotFeeQuote(t.fee_quote);
    check(
      typeof pinnedQ.signature === "string" &&
        safeQ.fee_wei === pinnedQ.fee_wei &&
        safeQ.expires_at_seconds === pinnedQ.expires_at_seconds &&
        safeQ.signature.toLowerCase() === pinnedQ.signature.toLowerCase(),
    );
  }
  const conditions = [[1, t.arbiter, "0x", 0]];
  const conditionsHash = keccak256(
    coder.encode([condition + "[]"], [conditions]),
  );
  const quoteHash = keccak256(
    coder.encode(
      [
        "uint256",
        "address",
        "address",
        "address",
        "address",
        "uint256",
        "uint64",
        "bytes32",
        "bytes32",
        "uint256",
        "uint64",
      ],
      [
        base.id,
        t.contract,
        t.payer,
        t.payee,
        t.token,
        t.amount_micro,
        t.expires_at_seconds,
        t.terms_hash,
        conditionsHash,
        fee,
        safeQ.expires_at_seconds,
      ],
    ),
  );
  let recovered: string;
  try {
    recovered = verifyMessage(getBytes(quoteHash), safeQ.signature);
  } catch {
    check(false);
  }
  check(recovered.toLowerCase() === feeSigner);
  return {
    to: t.contract,
    value: fee,
    data: abi.encodeFunctionData("createAgreement", [
      [
        t.payee,
        t.token,
        t.amount_micro,
        t.expires_at_seconds,
        t.terms_hash,
        conditions,
      ],
      [fee, safeQ.expires_at_seconds, safeQ.signature],
    ]),
  };
}

const GAS_FIELDS = [
  "nonce",
  "gas_limit",
  "max_fee_per_gas_wei",
  "max_priority_fee_per_gas_wei",
] as const;

export function snapshotBaseBullBuyerGas(gas: unknown): BullBaseGas {
  check(isObject(gas));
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

/** Reconstruct the canonical payer request from the reserved terms and the fee authority's signed quote. */
export function prepareBaseBullBuyerTransaction(
  t: BullSigningTerms,
  step: BullBuyerStep,
  gas: BullBaseGas,
  quote: BullFeeQuote,
  feeSigner: string,
  nowSeconds: number,
) {
  checked(t);
  check(
    expiry(nowSeconds) < t.expires_at_seconds &&
      (step === "approve" || step === "fund"),
  );
  // Approval also requires a valid quote for the very order that will use the allowance.
  const fund = fundingCall(t, quote, feeSigner, nowSeconds);
  const call =
    step === "fund"
      ? fund
      : {
          to: t.token,
          value: 0n,
          data: abi.encodeFunctionData("approve", [t.contract, t.amount_micro]),
        };
  const safeGas = snapshotBaseBullBuyerGas(gas);
  const gasLimit = amount(safeGas.gas_limit),
    maxFee = amount(safeGas.max_fee_per_gas_wei);
  const priority = amount(safeGas.max_priority_fee_per_gas_wei);
  check(
    Number.isSafeInteger(safeGas.nonce) &&
      safeGas.nonce >= 0 &&
      gasLimit >= 21000n &&
      maxFee > 0n &&
      priority <= maxFee &&
      gasLimit * maxFee <= amount(t.max_gas_cost_wei),
  );
  return Transaction.from({
    type: 2,
    chainId: base.id,
    nonce: safeGas.nonce,
    ...call,
    gasLimit,
    maxFeePerGas: maxFee,
    maxPriorityFeePerGas: priority,
    accessList: [],
  }).unsignedSerialized;
}

function signedEnvelope(t: BullSigningTerms, raw: string) {
  checked(t);
  check(
    typeof raw === "string" &&
      raw.length <= 8194 &&
      /^0x02(?:[0-9a-fA-F]{2})+$/.test(raw),
  );
  let tx: Transaction;
  let sender: string | undefined;
  try {
    tx = Transaction.from(raw);
    sender = tx.from?.toLowerCase();
  } catch {
    check(false);
  }
  check(
    tx.type === 2 &&
      tx.chainId === BigInt(base.id) &&
      tx.isSigned() &&
      tx.serialized === raw.toLowerCase() &&
      sender === t.payer &&
      tx.accessList?.length === 0 &&
      tx.maxFeePerGas !== null &&
      tx.maxFeePerGas > 0n &&
      tx.maxPriorityFeePerGas !== null &&
      tx.maxPriorityFeePerGas <= tx.maxFeePerGas &&
      tx.gasLimit >= 21000n &&
      tx.gasLimit * tx.maxFeePerGas <= amount(t.max_gas_cost_wei),
  );
  return tx;
}

function decodeFundingQuote(data: string): BullFeeQuote {
  try {
    // Materialize deferred ABI values before leaving the decoder boundary.
    const [, quote] = abi.decodeFunctionData("createAgreement", data).toArray(true);
    return {
      fee_wei: String(quote[0]),
      expires_at_seconds: Number(quote[1]),
      signature: String(quote[2]),
    };
  } catch {
    check(false);
  }
}

/** Independent decode of signed type-2 bytes. This checks the L2 execution ceiling.
 * Enforce additional Base fees and the current wallet mandate separately before submitting. */
export function verifyBaseBullFundingEnvelope(
  t: BullSigningTerms,
  rawTransaction: string,
  feeSigner: string,
  nowSeconds: number,
) {
  const tx = signedEnvelope(t, rawTransaction);
  check(
    expiry(nowSeconds) < t.expires_at_seconds &&
      tx.to?.toLowerCase() === t.contract,
  );
  const quote = decodeFundingQuote(tx.data);
  const call = fundingCall(t, quote, feeSigner, nowSeconds);
  // Full re-encoding also rejects reordered offsets, extra conditions, and trailing calldata.
  check(tx.data === call.data && tx.value === call.value);
  return {
    transaction_hash: tx.hash!,
    sender: t.payer,
    nonce: tx.nonce,
    gas_cost_wei: (tx.gasLimit * tx.maxFeePerGas!).toString(),
    protocol_fee_wei: quote.fee_wei,
    quote_expiry_seconds: quote.expires_at_seconds,
  };
}

/** A wallet may sign only the exact saved request. */
export function verifyBaseBullBuyerSignature(
  t: BullSigningTerms,
  unsigned: string,
  raw: string,
) {
  const tx = signedEnvelope(t, raw);
  check(tx.unsignedSerialized === unsigned);
  return tx.hash!;
}

function snapshotQuoteStep(step: unknown) {
  check(isObject(step));
  const name = ownData(step, "name");
  const tx = ownData(step, "transaction");
  check(isObject(tx));
  return {
    name,
    transaction: {
      chainId: ownData(tx, "chainId"),
      from: ownData(tx, "from"),
      to: ownData(tx, "to"),
      value: ownData(tx, "value"),
      data: ownData(tx, "data"),
    },
  };
}

/** Check the returned unsigned planner calls before either owner approves the exact expiry. */
export function verifyBaseBullQuoteSteps(
  t: BullSigningTerms,
  steps: readonly {
    name: string;
    transaction: {
      chainId: number;
      from: string;
      to: string;
      value: string;
      data: string;
    };
  }[],
  feeSigner: string,
  nowSeconds: number,
) {
  checked(t);
  check(expiry(nowSeconds) < t.expires_at_seconds && Array.isArray(steps) && steps.length === 2);
  const approve = snapshotQuoteStep(ownData(steps, 0));
  const create = snapshotQuoteStep(ownData(steps, 1));
  const a = approve.transaction,
    c = create.transaction;
  check(
    approve.name === "approve" &&
      create.name === "createAgreement" &&
      a.chainId === base.id &&
      c.chainId === base.id &&
      typeof a.from === "string" &&
      typeof c.from === "string" &&
      typeof a.to === "string" &&
      typeof c.to === "string" &&
      typeof a.data === "string" &&
      typeof c.data === "string" &&
      a.data.length <= 8194 &&
      c.data.length <= 8194 &&
      a.from.toLowerCase() === t.payer &&
      c.from.toLowerCase() === t.payer &&
      a.to.toLowerCase() === t.token &&
      c.to.toLowerCase() === t.contract &&
      a.value === "0" &&
      a.data.toLowerCase() ===
        abi.encodeFunctionData("approve", [t.contract, t.amount_micro]),
  );
  const data = c.data.toLowerCase();
  const quote = decodeFundingQuote(data);
  const call = fundingCall(t, quote, feeSigner, nowSeconds);
  check(data === call.data && c.value === call.value.toString());
  return quote;
}
