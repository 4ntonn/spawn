import { Transaction } from "ethers/transaction";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { BullFundedOrderStore, type BullOrder, type BullSettlementKind } from "./bull-funded-order";
import { BullBaseBuyerWalletJournal, requireUnusedBullWalletNonce } from "./bull-base-buyer-wallet";
import type { BullBaseRpc } from "./bull-base-funding";
import type { BullBaseGas } from "./bull-base-signed";
import {
  prepareBaseBullSettlementRequest,
  snapshotBaseBullSettlementGas,
  verifyBaseBullSettlementSignature,
  type BullBaseSettlementRequest,
} from "./bull-base-settlement-signed";

export interface BullBaseSettlementMandate {
  /** Current signer, owner/installation, exact review, order and full fee authority. */
  allows(request: Readonly<BullBaseSettlementRequest>): boolean;
  /** Idempotent by request_id. Recover the original signature; never broadcast here. */
  signOnly(request: Readonly<BullBaseSettlementRequest>): Promise<string>;
  /** A trusted, fee-enforcing transport must atomically recheck authority and
   * enforce the L1/operator ceiling. Ordinary raw-transaction RPC is not this port.
   * Recover or resubmit only these exact bytes; never replace the transaction.
   */
  submitWithinFeeBound(request: Readonly<BullBaseSettlementRequest>, signed: string): Promise<string>;
}
type Row = {
  order_id: string;
  sender: string;
  nonce: number;
  body: string;
  signed: string | null;
  tx_hash: string | null;
};
function check(ok: unknown, code: string): asserts ok {
  assert(ok, code, 409);
}
function ownObservedHash(seen: unknown): string {
  check(seen !== null && typeof seen === "object", "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED");
  let isArr = false;
  let desc: PropertyDescriptor | undefined;
  try {
    isArr = Array.isArray(seen);
    if (!isArr) desc = Object.getOwnPropertyDescriptor(seen, "hash");
  } catch {
    check(false, "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED");
  }
  check(!isArr && desc && desc.enumerable && "value" in desc && typeof desc.value === "string", "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED");
  return desc.value;
}
const SETTLEMENT_REQUEST_FIELDS = ["schema", "order_id", "order_digest", "agreement_id", "kind", "sender", "review_receipt_id", "review_digest", "approval_transaction_hash", "funding_transaction_hash", "unsigned_transaction", "additional_fee_bound_wei", "prior_gas_bound_wei", "settlement_gas_bound_wei", "aggregate_gas_bound_wei", "max_gas_cost_wei", "request_id"];
function decoded(row: Row): BullBaseSettlementRequest {
  try {
    const request = JSON.parse(row.body) as BullBaseSettlementRequest;
    const fields = new Set(SETTLEMENT_REQUEST_FIELDS);
    if (request.kind === "release") {
      fields.add("attestation_request_id");
      fields.add("attestation_transaction_hash");
    } else if (Object.hasOwn(request, "attestation_request_id")) {
      fields.add("attestation_request_id");
    }
    const keys = Object.keys(request);
    if (keys.length !== fields.size || keys.some((key) => !fields.has(key)))
      throw Error("invalid request fields");
    const { request_id, ...rest } = request;
    const tx = Transaction.from(request.unsigned_transaction);
    if (request.schema !== "spawn.bull-base-settlement-wallet-request.v1" ||
      request_id !== hash(rest) || request.order_id !== row.order_id ||
      request.sender !== row.sender || tx.nonce !== row.nonce ||
      !["release", "refund"].includes(request.kind) ||
      tx.isSigned() || tx.unsignedSerialized !== request.unsigned_transaction ||
      (row.signed === null) !== (row.tx_hash === null)) throw Error("invalid row");
    if (row.signed !== null) {
      const signed = Transaction.from(row.signed);
      if (!signed.isSigned() || signed.hash !== row.tx_hash ||
          signed.serialized !== row.signed ||
          signed.unsignedSerialized !== request.unsigned_transaction ||
          signed.from?.toLowerCase() !== request.sender) throw Error("invalid signature");
    }
    return request;
  } catch {
    throw new DomainError("BULL_SETTLEMENT_WALLET_REQUEST_CORRUPT", 500);
  }
}

/** Same trusted wallet-side SQLite transaction as the order and buyer journal.
 * One immutable terminal request per order, one reservation per sender/nonce.
 * No signed bytes are returned by the read/status interface.
 */
export class BullBaseSettlementWalletJournal {
  private orders: BullFundedOrderStore;
  private buyer: BullBaseBuyerWalletJournal;
  constructor(private sql: SqlLike, private tx: <T>(fn: () => T) => T,
    private now = Date.now) {
    this.orders = new BullFundedOrderStore(sql, tx, now);
    this.buyer = new BullBaseBuyerWalletJournal(sql, tx, this.orders, now);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_settlement_wallet_requests(
      order_id TEXT PRIMARY KEY, sender TEXT NOT NULL, nonce INTEGER NOT NULL,
      body TEXT NOT NULL, signed TEXT, tx_hash TEXT UNIQUE,
      UNIQUE(sender,nonce))`);
  }
  private entry(id: string) {
    return rows<Row>(this.sql,
      "SELECT order_id,sender,nonce,body,signed,tx_hash FROM bull_settlement_wallet_requests WHERE order_id=?", id)[0];
  }
  private must(id: string) {
    const row = this.entry(id), order = this.orders.read(id);
    check(row && order, "BULL_SETTLEMENT_WALLET_REQUEST_REQUIRED");
    const request = decoded(row);
    check(order.order_digest === request.order_digest &&
      order.lock?.agreement_id === request.agreement_id &&
      order.funding_tx === request.funding_transaction_hash,
      "BULL_SETTLEMENT_WALLET_REQUEST_STALE");
    return { row, order, request };
  }
  read(id: string) {
    const row = this.entry(id);
    return row ? { request: decoded(row), transaction_hash: row.tx_hash } : null;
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
  private allowed(mandate: BullBaseSettlementMandate, request: BullBaseSettlementRequest) {
    let ok = false;
    try {
      ok =
        mandate !== null &&
        typeof mandate === "object" &&
        typeof mandate.allows === "function" &&
        mandate.allows(Object.freeze({ ...request })) === true;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
    }
    check(ok, "BULL_WALLET_MANDATE_REQUIRED");
  }
  private mandateMethod<K extends "signOnly" | "submitWithinFeeBound">(
    mandate: BullBaseSettlementMandate,
    key: K,
  ): BullBaseSettlementMandate[K] {
    let fn: unknown;
    try {
      fn = mandate !== null && typeof mandate === "object" ? mandate[key] : undefined;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
    }
    check(typeof fn === "function", "BULL_WALLET_MANDATE_REQUIRED");
    return fn as BullBaseSettlementMandate[K];
  }
  /** Reconstruct from the current order without erasing the durable intent.
   * Only the already pinned exact hash may use this verification projection.
   * No observation, terminal or deferred-credit state can authorize a send.
   */
  private prePinOrder(order: BullOrder, row: Row, request: BullBaseSettlementRequest): BullOrder {
    if (!order.settlement_intent) {
      check(row.tx_hash === null, "BULL_ORIGINAL_SETTLEMENT_REQUIRED");
      return order;
    }
    const intent = order.settlement_intent;
    check(row.tx_hash && intent.transaction_hash === row.tx_hash &&
      intent.kind === request.kind && intent.review_receipt_id === request.review_receipt_id &&
      order.status === "settlement_intent" && !order.terminal && !order.deferred_credit,
      "BULL_ORIGINAL_SETTLEMENT_REQUIRED");
    return { ...order, settlement_intent: null, status: request.kind === "release" ? "reviewed" : "funded" };
  }
  private revalidate(order: BullOrder, row: Row, request: BullBaseSettlementRequest) {
    const projected = this.prePinOrder(order, row, request);
    const unsigned = Transaction.from(request.unsigned_transaction);
    const expected = prepareBaseBullSettlementRequest(projected, request.kind, {
      nonce: unsigned.nonce, gas_limit: unsigned.gasLimit.toString(),
      max_fee_per_gas_wei: unsigned.maxFeePerGas?.toString() ?? "",
      max_priority_fee_per_gas_wei: unsigned.maxPriorityFeePerGas?.toString() ?? "",
    }, request.additional_fee_bound_wei, this.buyer, this.nowSeconds());
    check(hash(request) === hash(expected), "BULL_SETTLEMENT_WALLET_REQUEST_STALE");
    return projected;
  }
  prepare(id: string, kind: BullSettlementKind, gas: BullBaseGas, additionalFeeBoundWei: string,
    mandate: BullBaseSettlementMandate) {
    return this.tx(() => {
      const safeGas = snapshotBaseBullSettlementGas(gas);
      const order = this.orders.read(id);
      check(order, "BULL_ORDER_NOT_FOUND");
      const old = this.entry(id);
      const projected = old ? this.prePinOrder(order, old, decoded(old)) : order;
      const request = prepareBaseBullSettlementRequest(projected, kind, safeGas, additionalFeeBoundWei,
        this.buyer, this.nowSeconds());
      this.allowed(mandate, request);
      if (old) {
        check(decoded(old).request_id === request.request_id, "BULL_ORIGINAL_SETTLEMENT_REQUIRED");
        return request;
      }
      requireUnusedBullWalletNonce(this.sql, request.sender, safeGas.nonce);
      this.sql.exec("INSERT INTO bull_settlement_wallet_requests(order_id,sender,nonce,body) VALUES(?,?,?,?)",
        id, request.sender, safeGas.nonce, JSON.stringify(request));
      return request;
    });
  }
  acceptSignature(id: string, raw: string, mandate: BullBaseSettlementMandate) {
    return this.tx(() => {
      const { row, order, request } = this.must(id);
      this.allowed(mandate, request);
      if (row.tx_hash) {
        check(typeof raw === "string" && raw.toLowerCase() === row.signed, "BULL_ORIGINAL_SETTLEMENT_SIGNATURE_REQUIRED");
        return row.tx_hash;
      }
      const projected = this.revalidate(order, row, request);
      const txHash = verifyBaseBullSettlementSignature(projected, request, raw, this.buyer, this.nowSeconds());
      this.orders.planSettlement(id, request.kind, txHash);
      this.sql.exec("UPDATE bull_settlement_wallet_requests SET signed=?,tx_hash=? WHERE order_id=?", raw.toLowerCase(), txHash, id);
      return txHash;
    });
  }
  async sign(id: string, mandate: BullBaseSettlementMandate) {
    const { row, order, request } = this.must(id);
    this.allowed(mandate, request);
    if (row.tx_hash) return row.tx_hash;
    this.revalidate(order, row, request);
    const signOnly = this.mandateMethod(mandate, "signOnly");
    const raw = await signOnly.call(mandate, Object.freeze({ ...request }));
    return this.acceptSignature(id, raw, mandate);
  }
  /** Read-only recovery even when permission or the release window has expired.
   * A missing transaction is uncertain, never proof of no effect.
   */
  async observe(id: string, rpc: BullBaseRpc) {
    const { row } = this.must(id);
    if (!row.tx_hash) return { transaction_hash: null, observed: false };
    check(typeof rpc === "function", "BULL_BASE_CHAIN_REQUIRED");
    let chainId: unknown;
    try {
      chainId = await rpc("eth_chainId", []);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      check(false, "BULL_BASE_CHAIN_REQUIRED");
    }
    check(chainId === "0x2105", "BULL_BASE_CHAIN_REQUIRED");
    let seen: unknown;
    try {
      seen = await rpc("eth_getTransactionByHash", [row.tx_hash]);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      check(false, "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED");
    }
    check(seen === null || ownObservedHash(seen) === row.tx_hash,
      "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED");
    return { transaction_hash: row.tx_hash, observed: seen !== null };
  }
  async submit(id: string, mandate: BullBaseSettlementMandate, rpc: BullBaseRpc) {
    const original = this.must(id);
    check(original.row.signed && original.row.tx_hash, "BULL_SIGNED_ORIGINAL_REQUIRED");
    this.allowed(mandate, original.request);
    const observation = await this.observe(id, rpc);
    if (observation.observed) return original.row.tx_hash;
    const tx = Transaction.from(original.row.signed);
    const before = this.must(id);
    this.revalidate(before.order, before.row, before.request);
    this.allowed(mandate, before.request);
    // No signing, wallet switch or new nonce here. The exact direct call must
    // still succeed in the configured node's pending state.
    const result = await rpc("eth_call", [{
      from: original.request.sender, to: tx.to, data: tx.data,
      gas: "0x" + tx.gasLimit.toString(16), value: "0x0",
    }, "pending"]);
    check(result === "0x", "BULL_WALLET_SIMULATION_FAILED");
    const current = this.must(id);
    this.revalidate(current.order, current.row, current.request);
    check(current.row.tx_hash === original.row.tx_hash &&
      current.row.signed === original.row.signed &&
      current.request.request_id === original.request.request_id,
      "BULL_ORIGINAL_SETTLEMENT_REQUIRED");
    this.allowed(mandate, current.request);
    const submitWithinFeeBound = this.mandateMethod(mandate, "submitWithinFeeBound");
    const submitted = await submitWithinFeeBound.call(mandate, Object.freeze({ ...current.request }), original.row.signed);
    check(typeof submitted === "string" && submitted.toLowerCase() === original.row.tx_hash,
      "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED");
    return original.row.tx_hash;
  }
}
