import { Transaction } from "ethers/transaction";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import {
  observeBaseBullAttestation, prepareBaseBullAttestation, prepareBaseBullAttestationRequest,
  snapshotBaseBullAttestationGas,
  type BaseBullAttestationReceipt, type BullBaseAttestationRequest,
} from "./bull-base-attestation";
import { BullBaseBuyerWalletJournal, requireUnusedBullWalletNonce } from "./bull-base-buyer-wallet";
import type { BullBaseRpc } from "./bull-base-funding";
import type { BullBaseGas } from "./bull-base-signed";
import { BullFundedOrderStore, type BullOrder } from "./bull-funded-order";

type Mandate = { allows(request: Readonly<BullBaseAttestationRequest>): boolean };
type Row = { order_id: string; sender: string; nonce: number; body: string;
  signed: string | null; tx_hash: string | null; receipt: string | null };
const REQUEST_FIELDS = new Set(["additional_fee_bound_wei", "aggregate_gas_bound_wei", "agreement_id", "anchor_block_hash", "anchor_block_number", "approval_transaction_hash", "attestation_gas_bound_wei", "data", "expires_at_seconds", "funding_transaction_hash", "max_gas_cost_wei", "order_digest", "order_id", "prior_gas_bound_wei", "request_id", "review_digest", "review_receipt_id", "review_recorded_at_ms", "schema", "sender", "to", "unsigned_transaction", "value"]);
const RECEIPT_FIELDS = new Set(["agreement_id", "block_hash", "block_number", "block_timestamp_seconds", "request_id", "review_digest", "transaction_hash", "transaction_index"]);

function check(ok: unknown, code: string): asserts ok { assert(ok, code, 409); }
function parseUint256(value: unknown): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value)) throw Error();
  const n = BigInt(value);
  if (n >= 1n << 256n) throw Error();
  return n;
}
function hasMandate(mandate: unknown): mandate is Mandate {
  try {
    return mandate !== null && typeof mandate === "object" && typeof (mandate as Mandate).allows === "function";
  } catch (error) {
    if (error instanceof DomainError) throw error;
    return false;
  }
}
function requireMandate(mandate: Mandate, request: BullBaseAttestationRequest) {
  let ok = false;
  try {
    ok = hasMandate(mandate) && mandate.allows(Object.freeze({ ...request })) === true;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
  }
  check(ok, "BULL_WALLET_MANDATE_REQUIRED");
}

function saved(sql: SqlLike, id: string) {
  const row = rows<Row>(sql, "SELECT * FROM bull_attestation_wallet_requests WHERE order_id=?", id)[0];
  if (!row) return null;
  try {
    const request = JSON.parse(row.body) as BullBaseAttestationRequest;
    if ((Object.keys(request).length !== REQUEST_FIELDS.size ||
      Object.keys(request).some((key) => !REQUEST_FIELDS.has(key))))
      throw Error();
    const { request_id, ...body } = request;
    const tx = Transaction.from(request.unsigned_transaction);
    const additional = parseUint256(request.additional_fee_bound_wei);
    const prior = parseUint256(request.prior_gas_bound_wei);
    const bound = parseUint256(request.attestation_gas_bound_wei);
    const aggregate = parseUint256(request.aggregate_gas_bound_wei);
    const maxGas = parseUint256(request.max_gas_cost_wei);
    if (request.schema !== "spawn.bull-base-attestation-wallet-request.v1" ||
      hash(body) !== request_id || request.order_id !== row.order_id || request.sender !== row.sender ||
      !Number.isSafeInteger(request.anchor_block_number) || request.anchor_block_number < 0 ||
      tx.nonce !== row.nonce || tx.isSigned() || tx.unsignedSerialized !== request.unsigned_transaction ||
      tx.type !== 2 || tx.chainId !== 8453n || tx.to?.toLowerCase() !== request.to ||
      tx.value !== 0n || tx.data !== request.data || tx.maxFeePerGas === null ||
      tx.gasLimit * tx.maxFeePerGas + additional !== bound ||
      prior + bound !== aggregate || aggregate > maxGas ||
      (row.signed === null) !== (row.tx_hash === null)) throw Error();
    if (row.signed !== null) {
      const signed = Transaction.from(row.signed);
      if (!signed.isSigned() || signed.hash !== row.tx_hash || signed.serialized !== row.signed ||
        signed.unsignedSerialized !== request.unsigned_transaction || signed.from?.toLowerCase() !== row.sender) throw Error();
    }
    const receipt: BaseBullAttestationReceipt | null = row.receipt === null ? null : JSON.parse(row.receipt);
    if (row.receipt !== null && (!row.tx_hash || !receipt ||
      (Object.keys(receipt).length !== RECEIPT_FIELDS.size ||
      Object.keys(receipt).some((key) => !RECEIPT_FIELDS.has(key))) ||
      receipt.request_id !== request_id ||
      receipt.transaction_hash !== row.tx_hash || receipt.agreement_id !== request.agreement_id ||
      receipt.review_digest !== request.review_digest || !/^0x[0-9a-f]{64}$/.test(receipt.block_hash) ||
      !Number.isSafeInteger(receipt.block_number) || receipt.block_number <= request.anchor_block_number)) throw Error();
    return { request, transaction_hash: row.tx_hash, receipt };
  } catch { throw new DomainError("BULL_ATTESTATION_RESERVATION_CORRUPT", 500); }
}

/** Retain the full maximum even for an unsigned or unconfirmed attestation.
 * Absence is possible on a pre-attestation database. */
export function readBullAttestationHold(sql: SqlLike, order: BullOrder) {
  if (!rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='bull_attestation_wallet_requests'").length) return null;
  const retained = saved(sql, order.terms.order_id);
  if (!retained) return null;
  const { request, receipt, transaction_hash } = retained;
  check(request.order_digest === order.order_digest && request.funding_transaction_hash === order.funding_tx &&
    request.agreement_id === order.lock?.agreement_id && request.sender === order.terms.arbiter &&
    request.to === order.terms.contract && request.max_gas_cost_wei === order.terms.max_gas_cost_wei, "BULL_ATTESTATION_RESERVATION_STALE");
  return { request_id: request.request_id, transaction_hash, finalized: receipt !== null && request.review_digest === hash(order.review),
    approval_transaction_hash: request.approval_transaction_hash, buyer_held: BigInt(request.prior_gas_bound_wei),
    nonce: Transaction.from(request.unsigned_transaction).nonce, bound: BigInt(request.attestation_gas_bound_wei) };
}

/** Private operator journal. Produces an unsigned request and reconciles a pinned
 * original. No broadcaster or signing implementation is provided. */
export class BullBaseAttestationWalletJournal {
  private orders: BullFundedOrderStore;
  private buyer: BullBaseBuyerWalletJournal;
  constructor(private sql: SqlLike, private tx: <T>(fn: () => T) => T, private now = Date.now) {
    this.orders = new BullFundedOrderStore(sql, tx, now);
    this.buyer = new BullBaseBuyerWalletJournal(sql, tx, this.orders, now);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_attestation_wallet_requests(
      order_id TEXT PRIMARY KEY, sender TEXT NOT NULL, nonce INTEGER NOT NULL, body TEXT NOT NULL,
      signed TEXT, tx_hash TEXT UNIQUE, receipt TEXT, UNIQUE(sender,nonce))`);
  }
  read(id: string) { return saved(this.sql, id); }
  private order(id: string) {
    const order = this.orders.read(id);
    check(order, "BULL_ORDER_NOT_FOUND");
    return order;
  }
  private nowSeconds(): number {
    let ms: unknown;
    try {
      ms = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_CLOCK_INVALID", 500);
    }
    assert(typeof ms === "number" && Number.isFinite(ms) && ms > 0, "BULL_WALLET_CLOCK_INVALID", 500);
    return Math.floor(ms / 1000);
  }
  async prepare(id: string, gas: BullBaseGas, additional: string, mandate: Mandate, rpc: BullBaseRpc) {
    check(hasMandate(mandate), "BULL_WALLET_MANDATE_REQUIRED");
    const safeGas = snapshotBaseBullAttestationGas(gas);
    const order = this.order(id);
    this.buyer.requireAttestationFeeCoverage(order);
    const old = this.read(id);
    const observed = old?.request ?? await prepareBaseBullAttestation(order, rpc);
    return this.tx(() => {
      const current = this.read(id);
      const latest = this.order(id);
      this.buyer.requireAttestationFeeCoverage(latest);
      const request = prepareBaseBullAttestationRequest(latest, current?.request ?? observed, safeGas,
        additional, this.buyer, this.nowSeconds());
      requireMandate(mandate, request);
      if (current) {
        check(request.request_id === current.request.request_id, "BULL_ORIGINAL_ATTESTATION_REQUIRED");
        return current.request;
      }
      if (rows(this.sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='bull_settlement_wallet_requests'").length) {
        check(!rows(this.sql, "SELECT 1 FROM bull_settlement_wallet_requests WHERE order_id=?", id).length,
          "BULL_SETTLEMENT_ALREADY_RESERVED");
      }
      requireUnusedBullWalletNonce(this.sql, request.sender, safeGas.nonce);
      this.sql.exec("INSERT INTO bull_attestation_wallet_requests(order_id,sender,nonce,body) VALUES(?,?,?,?)",
        id, request.sender, safeGas.nonce, JSON.stringify(request));
      return request;
    });
  }
  acceptSignature(id: string, raw: string, mandate: Mandate) {
    return this.tx(() => {
      const row = this.read(id);
      check(row, "BULL_ORIGINAL_ATTESTATION_REQUIRED");
      const { request } = row;
      requireMandate(mandate, request);
      check(typeof raw === "string" && raw.length <= 4098 && /^0x02(?:[0-9a-fA-F]{2})+$/.test(raw),
        "BULL_ATTESTATION_SIGNATURE_MISMATCH");
      let signed: Transaction;
      let sender: string | undefined;
      try {
        signed = Transaction.from(raw);
        sender = signed.from?.toLowerCase();
      } catch {
        check(false, "BULL_ATTESTATION_SIGNATURE_MISMATCH");
      }
      check(signed.isSigned() && signed.serialized === raw.toLowerCase() && signed.hash &&
        signed.unsignedSerialized === request.unsigned_transaction && sender === request.sender,
        "BULL_ATTESTATION_SIGNATURE_MISMATCH");
      if (row.transaction_hash) {
        check(row.transaction_hash === signed.hash, "BULL_ORIGINAL_ATTESTATION_REQUIRED");
        return row.transaction_hash;
      }
      const order = this.order(id);
      this.buyer.requireAttestationFeeCoverage(order);
      const expected = prepareBaseBullAttestationRequest(order, request, {
        nonce: signed.nonce, gas_limit: signed.gasLimit.toString(), max_fee_per_gas_wei: signed.maxFeePerGas!.toString(),
        max_priority_fee_per_gas_wei: signed.maxPriorityFeePerGas!.toString(),
      }, request.additional_fee_bound_wei, this.buyer, this.nowSeconds());
      check(expected.request_id === request.request_id, "BULL_ORIGINAL_ATTESTATION_REQUIRED");
      this.sql.exec("UPDATE bull_attestation_wallet_requests SET signed=?,tx_hash=? WHERE order_id=?", signed.serialized, signed.hash, id);
      return signed.hash;
    });
  }
  async confirm(id: string, rpc: BullBaseRpc) {
    const row = this.read(id);
    check(row?.transaction_hash, "BULL_SIGNED_ORIGINAL_REQUIRED");
    if (row.receipt) return row.receipt;
    let order = this.order(id);
    if (hash(order.review) !== row.request.review_digest) {
      const original = this.orders.workHistory(id).find(item =>
        item.kind === "review" && hash(item.receipt) === row.request.review_digest);
      check(original && "decision" in original.receipt, "BULL_ORIGINAL_REVIEW_REQUIRED");
      // Historical evidence can reconcile its own transaction. Release checks the live review separately.
      order = { ...order, review: original.receipt, delivery: original.receipt.delivery, review_checkpoint: {
        review_receipt_id: row.request.review_receipt_id, recorded_at_ms: row.request.review_recorded_at_ms,
        block_number: row.request.anchor_block_number, block_hash: row.request.anchor_block_hash,
      } };
    }
    const receipt = await observeBaseBullAttestation(order, row.request, row.transaction_hash, rpc);
    if (!receipt) return null;
    return this.tx(() => {
      const current = this.read(id);
      check(current?.request.request_id === receipt.request_id && current.transaction_hash === receipt.transaction_hash,
        "BULL_ORIGINAL_ATTESTATION_REQUIRED");
      readBullAttestationHold(this.sql, this.order(id));
      if (current.receipt) {
        check(hash(current.receipt) === hash(receipt), "BULL_ORIGINAL_ATTESTATION_REQUIRED");
        return current.receipt;
      }
      this.sql.exec("UPDATE bull_attestation_wallet_requests SET receipt=? WHERE order_id=?", JSON.stringify(receipt), id);
      return receipt;
    });
  }
}
