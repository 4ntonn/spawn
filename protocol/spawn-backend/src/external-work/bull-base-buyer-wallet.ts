import { Transaction } from "ethers/transaction";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { BullFundedOrderStore, type BullOrder } from "./bull-funded-order";
import { readBullAttestationHold } from "./bull-base-attestation-reservation";
import type { BullBaseRpc } from "./bull-base-funding";
import {
  BULL_BASE_FEE_SIGNER,
  prepareBaseBullBuyerTransaction,
  snapshotBaseBullBuyerGas,
  verifyBaseBullBuyerSignature,
  verifyBaseBullFundingEnvelope,
  type BullBuyerStep,
  type BullBaseGas,
  type BullFeeQuote,
} from "./bull-base-signed";

export interface BullBuyerWalletRequest {
  request_id: string;
  order_id: string;
  order_digest: string;
  step: BullBuyerStep;
  sender: string;
  unsigned_transaction: string;
  quote_expiry_seconds: number;
  additional_fee_bound_wei: string;
  max_gas_cost_wei: string;
}

export interface BullBaseBuyerAuthority {
  /** Check the active owner/installation and exact payer, order, step and cumulative fee authority. */
  allows(request: Readonly<BullBuyerWalletRequest>): boolean;
}

export interface BullBaseBuyerSigningMandate extends BullBaseBuyerAuthority {
  /** Recover an original request by ID or sign its exact bytes without broadcasting. */
  signOnly(request: Readonly<BullBuyerWalletRequest>): Promise<string>;
}

export interface BullBaseBuyerSubmissionMandate extends BullBaseBuyerAuthority {
  /** Only a wallet capable of enforcing the extra Base fee ceiling at submission may implement this port.
   * An ordinary eth_sendRawTransaction transport or current fee estimate cannot enforce that ceiling. */
  submitWithinFeeBound(
    request: Readonly<BullBuyerWalletRequest>,
    signed: string,
  ): Promise<string>;
}

export interface BullBaseBuyerMandate extends BullBaseBuyerSigningMandate, BullBaseBuyerSubmissionMandate {}

type Row = {
  order_id: string;
  step: BullBuyerStep;
  sender: string;
  nonce: number;
  body: string;
  signed: string | null;
  tx_hash: string | null;
  gas_bound: string;
};
async function checkAllowance(
  order: BullOrder,
  step: BullBuyerStep,
  rpc: BullBaseRpc,
) {
  check(
    (await rpc("eth_chainId", [])) === "0x2105",
    "BULL_BASE_CHAIN_REQUIRED",
  );
  const { payer, contract, token, amount_micro } = order.terms;
  const data =
    "0xdd62ed3e" +
    payer.slice(2).padStart(64, "0") +
    contract.slice(2).padStart(64, "0");
  const allowance = await rpc("eth_call", [{ to: token, data }, "pending"]);
  check(
    typeof allowance === "string" &&
      /^0x[0-9a-fA-F]{64}$/.test(allowance) &&
      BigInt(allowance) === (step === "approve" ? 0n : BigInt(amount_micro)),
    "BULL_ALLOWANCE_MISMATCH",
  );
}
const REQUEST_FIELDS = new Set(["additional_fee_bound_wei", "max_gas_cost_wei", "order_digest", "order_id", "quote_expiry_seconds", "request_id", "sender", "step", "unsigned_transaction"]);

function check(ok: unknown, code: string): asserts ok {
  assert(ok, code, 409);
}

/** All Base wallet actions reserve nonces in the same SQLite transaction. Older
 * databases can have only the journals that have already been instantiated. */
export function requireUnusedBullWalletNonce(sql: SqlLike, sender: string, nonce: number) {
  for (const table of ["bull_buyer_wallet_requests", "bull_settlement_wallet_requests",
    "bull_credit_wallet_requests", "bull_attestation_wallet_requests"]) {
    if (rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", table).length) {
      check(!rows(sql, "SELECT 1 FROM " + table + " WHERE sender=? AND nonce=?", sender, nonce).length,
        "BULL_WALLET_NONCE_RESERVED");
    }
  }
}

/** Trusted wallet-side store. Keep signed bytes private; expose only original hash/status to room clients. */
export class BullBaseBuyerWalletJournal {
  constructor(
    private sql: SqlLike,
    private tx: <T>(fn: () => T) => T,
    private orders: BullFundedOrderStore,
    private now = Date.now,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_buyer_wallet_requests(
      order_id TEXT NOT NULL, step TEXT NOT NULL, sender TEXT NOT NULL, nonce INTEGER NOT NULL,
      body TEXT NOT NULL, gas_bound TEXT NOT NULL, signed TEXT, tx_hash TEXT UNIQUE,
      PRIMARY KEY(order_id,step), UNIQUE(sender,nonce))`);
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_attestation_fee_coverage(
      order_id TEXT PRIMARY KEY, funding_request_id TEXT NOT NULL)`);
  }
  private entry(id: string, step: BullBuyerStep) {
    return rows<Row>(
      this.sql,
      "SELECT order_id,step,sender,nonce,body,signed,tx_hash,gas_bound FROM bull_buyer_wallet_requests WHERE order_id=? AND step=?",
      id,
      step,
    )[0];
  }
  private request(row: Row): BullBuyerWalletRequest {
    try {
      const request = JSON.parse(row.body) as BullBuyerWalletRequest;
      if ((Object.keys(request).length !== REQUEST_FIELDS.size ||
      Object.keys(request).some((key) => !REQUEST_FIELDS.has(key))))
        throw Error("invalid request");
      const { request_id, ...body } = request;
      const tx = Transaction.from(request.unsigned_transaction);
      if (hash(body) !== request_id || request.order_id !== row.order_id ||
        request.step !== row.step || !["approve", "fund"].includes(request.step) ||
        request.sender !== row.sender || !/^0x[0-9a-f]{40}$/.test(request.sender) ||
        !Number.isSafeInteger(request.quote_expiry_seconds) || request.quote_expiry_seconds <= 0 ||
        tx.nonce !== row.nonce || tx.isSigned() || tx.type !== 2 || tx.chainId !== 8453n ||
        tx.unsignedSerialized !== request.unsigned_transaction ||
        tx.maxFeePerGas === null || tx.maxFeePerGas <= 0n ||
        !/^(0|[1-9]\d{0,77})$/.test(request.additional_fee_bound_wei) ||
        !/^(0|[1-9]\d{0,77})$/.test(request.max_gas_cost_wei) ||
        !/^(0|[1-9]\d{0,77})$/.test(row.gas_bound) ||
        tx.gasLimit * tx.maxFeePerGas + BigInt(request.additional_fee_bound_wei) !== BigInt(row.gas_bound) ||
        BigInt(row.gas_bound) > BigInt(request.max_gas_cost_wei) ||
        (row.signed === null) !== (row.tx_hash === null)) throw Error("invalid request");
      if (row.signed !== null) {
        const signed = Transaction.from(row.signed);
        if (!signed.isSigned() || signed.hash !== row.tx_hash || signed.serialized !== row.signed ||
          signed.unsignedSerialized !== request.unsigned_transaction ||
          signed.from?.toLowerCase() !== request.sender) throw Error("invalid signature");
      }
      return request;
    } catch {
      throw new DomainError("BULL_WALLET_REQUEST_CORRUPT", 500);
    }
  }

  private must(id: string, step: BullBuyerStep) {
    const row = this.entry(id, step),
      order = this.orders.read(id);
    check(row && order, "BULL_WALLET_REQUEST_REQUIRED");
    const request = this.request(row);
    check(request.order_digest === order.order_digest && request.sender === order.terms.payer &&
      request.max_gas_cost_wei === order.terms.max_gas_cost_wei &&
      (step !== "fund" || row.tx_hash === null || row.tx_hash === order.funding_tx),
      "BULL_WALLET_REQUEST_STALE");
    this.held(order);
    return { row, order, request };
  }
  private nowSeconds(): number {
    let ms: number;
    try {
      ms = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_CLOCK_INVALID", 500);
    }
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
      throw new DomainError("BULL_WALLET_CLOCK_INVALID", 500);
    }
    const seconds = Math.floor(ms / 1000);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      throw new DomainError("BULL_WALLET_CLOCK_INVALID", 500);
    }
    return seconds;
  }
  private current(
    order: BullOrder,
    request: BullBuyerWalletRequest,
    txHash: string | null,
  ) {
    const now = this.nowSeconds();
    check(
      order.order_digest === request.order_digest &&
        now < order.terms.expires_at_seconds &&
        now < request.quote_expiry_seconds &&
        !order.lock &&
        (order.status === "funding_intent" ||
          (order.status === "funding_submitted" &&
            (request.step === "fund"
              ? txHash && order.funding_tx === txHash
              : this.entry(request.order_id, "approve")))),
      "BULL_WALLET_REQUEST_STALE",
    );
  }
  read(orderId: string, step: BullBuyerStep) {
    const row = this.entry(orderId, step);
    if (!row) return null;
    return { request: this.request(row), transaction_hash: row.tx_hash };
  }
  requireAttestationFeeCoverage(order: BullOrder) {
    const id = order.terms.order_id;
    const covered = rows<{ funding_request_id: string }>(this.sql,
      "SELECT funding_request_id FROM bull_attestation_fee_coverage WHERE order_id=?", id)[0];
    const fund = this.entry(id, "fund");
    check(covered && fund && fund.tx_hash && fund.tx_hash === order.funding_tx &&
      covered.funding_request_id === this.request(fund).request_id, "BULL_ATTESTATION_FEE_HISTORY_REQUIRED");
  }
  readAttestation(order: BullOrder) {
    // A later attestation reservation cannot establish coverage for an earlier untracked fund.
    this.requireAttestationFeeCoverage(order);
    return readBullAttestationHold(this.sql, order);
  }
  private held(order: BullOrder) {
    const held = rows<Row>(this.sql,
      "SELECT order_id,step,sender,nonce,body,signed,tx_hash,gas_bound FROM bull_buyer_wallet_requests WHERE order_id=?",
      order.terms.order_id).reduce((sum, row) => {
        const request = this.request(row);
        check(request.order_digest === order.order_digest && request.sender === order.terms.payer &&
          request.max_gas_cost_wei === order.terms.max_gas_cost_wei, "BULL_WALLET_REQUEST_STALE");
        return sum + BigInt(row.gas_bound);
      }, 0n);
    check(held <= BigInt(order.terms.max_gas_cost_wei), "BULL_AGGREGATE_GAS_LIMIT");
    return held;
  }
  private allowed(
    mandate: BullBaseBuyerAuthority,
    request: BullBuyerWalletRequest,
  ) {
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
  private mandateMethod<
    T extends BullBaseBuyerAuthority,
    K extends keyof T,
  >(mandate: T, key: K): T[K] {
    let method: unknown;
    try {
      method =
        mandate !== null && typeof mandate === "object"
          ? mandate[key]
          : undefined;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_MANDATE_REQUIRED", 409);
    }
    check(typeof method === "function", "BULL_WALLET_MANDATE_REQUIRED");
    return method as T[K];
  }
  prepare(
    orderId: string,
    step: BullBuyerStep,
    gas: BullBaseGas,
    quote: BullFeeQuote,
    additionalFeeBoundWei: string,
    mandate: BullBaseBuyerAuthority,
  ) {
    return this.tx(() => {
      const safeGas = snapshotBaseBullBuyerGas(gas);
      const order = this.orders.read(orderId);
      check(order, "BULL_ORDER_NOT_FOUND");
      const unsigned = prepareBaseBullBuyerTransaction(
        order.terms,
        step,
        safeGas,
        quote,
        BULL_BASE_FEE_SIGNER,
        this.nowSeconds(),
      );
      check(
        typeof additionalFeeBoundWei === "string" &&
          /^(0|[1-9]\d{0,77})$/.test(additionalFeeBoundWei),
        "BULL_FEE_BOUND_REQUIRED",
      );
      const selected = {
        order_id: orderId,
        order_digest: order.order_digest,
        step,
        sender: order.terms.payer,
        unsigned_transaction: unsigned,
        quote_expiry_seconds: quote.expires_at_seconds,
        additional_fee_bound_wei: additionalFeeBoundWei,
        max_gas_cost_wei: order.terms.max_gas_cost_wei,
      };
      const request = { ...selected, request_id: hash(selected) };
      const old = this.entry(orderId, step);
      this.current(order, request, old?.tx_hash ?? null);
      this.allowed(mandate, request);
      if (old) {
        check(
          this.request(old).request_id === request.request_id,
          "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED",
        );
        return request;
      }
      requireUnusedBullWalletNonce(this.sql, request.sender, safeGas.nonce);
      const peer = this.entry(orderId, step === "approve" ? "fund" : "approve");
      if (peer) {
        const peerNonce = Transaction.from(
          this.request(peer).unsigned_transaction,
        ).nonce;
        check(
          step === "approve" ? safeGas.nonce < peerNonce : safeGas.nonce > peerNonce,
          "BULL_WALLET_NONCE_ORDER",
        );
      }
      const held = this.held(order);
      const bound =
        BigInt(safeGas.gas_limit) * BigInt(safeGas.max_fee_per_gas_wei) +
        BigInt(additionalFeeBoundWei);
      check(
        held + bound <= BigInt(order.terms.max_gas_cost_wei),
        "BULL_AGGREGATE_GAS_LIMIT",
      );
      this.sql.exec(
        "INSERT INTO bull_buyer_wallet_requests(order_id,step,sender,nonce,body,gas_bound) VALUES(?,?,?,?,?,?)",
        orderId,
        step,
        request.sender,
        safeGas.nonce,
        JSON.stringify(request),
        bound.toString(),
      );
      if (step === "fund") {
        this.sql.exec("INSERT INTO bull_attestation_fee_coverage(order_id,funding_request_id) VALUES(?,?)", orderId, request.request_id);
      }
      return request;
    });
  }
  /** Read-only lifecycle gate for trusted sign-only challenge hosts. Reuse the
   * journal's exact order and quote fences; a retained request alone is not
   * permission to initiate another signing action. */
  requireUnsignedSigningRequest(orderId: string, step: BullBuyerStep, requestId: string) {
    const { row, order, request } = this.must(orderId, step);
    check(request.request_id === requestId, "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    check(row.tx_hash === null && row.signed === null, "BULL_WALLET_ALREADY_SIGNED");
    this.current(order, request, null);
  }

  async acceptSignature(
    orderId: string,
    step: BullBuyerStep,
    raw: string,
    mandate: BullBaseBuyerAuthority,
    rpc: BullBaseRpc,
  ) {
    const original = this.must(orderId, step);
    if (step === "fund" && !original.row.tx_hash)
      await checkAllowance(original.order, step, rpc);
    return this.tx(() => {
      const { row, order, request } = this.must(orderId, step);
      const txHash = verifyBaseBullBuyerSignature(
        order.terms,
        request.unsigned_transaction,
        raw,
      );
      this.allowed(mandate, request);
      if (row.tx_hash) {
        check(
          row.tx_hash === txHash,
          "BULL_ORIGINAL_WALLET_SIGNATURE_REQUIRED",
        );
        return txHash;
      }
      this.current(order, request, null);
      if (step === "fund") {
        verifyBaseBullFundingEnvelope(
          order.terms,
          raw,
          BULL_BASE_FEE_SIGNER,
          this.nowSeconds(),
        );
        this.orders.bindFundingTransaction(orderId, txHash);
      }
      this.sql.exec(
        "UPDATE bull_buyer_wallet_requests SET signed=?,tx_hash=? WHERE order_id=? AND step=?",
        raw.toLowerCase(),
        txHash,
        orderId,
        step,
      );
      return txHash;
    });
  }

  async sign(
    orderId: string,
    step: BullBuyerStep,
    mandate: BullBaseBuyerSigningMandate,
    rpc: BullBaseRpc,
  ) {
    const { row, order, request } = this.must(orderId, step);
    this.allowed(mandate, request);
    if (row.tx_hash) return row.tx_hash;
    this.current(order, request, null);
    if (step === "fund") await checkAllowance(order, step, rpc);
    const current = this.must(orderId, step);
    this.allowed(mandate, current.request);
    if (current.row.tx_hash) return current.row.tx_hash;
    this.current(current.order, current.request, null);
    check(current.request.request_id === request.request_id, "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    const signOnly = this.mandateMethod(mandate, "signOnly");
    const raw = await signOnly.call(mandate, Object.freeze({ ...current.request }));
    return this.acceptSignature(orderId, step, raw, mandate, rpc);
  }
  async submit(
    orderId: string,
    step: BullBuyerStep,
    mandate: BullBaseBuyerSubmissionMandate,
    rpc: BullBaseRpc,
  ) {
    const { row, order, request } = this.must(orderId, step);
    check(row.signed && row.tx_hash, "BULL_SIGNED_ORIGINAL_REQUIRED");
    this.allowed(mandate, request);
    const terms = order.terms,
      tx = Transaction.from(row.signed);
    check(
      (await rpc("eth_chainId", [])) === "0x2105",
      "BULL_BASE_CHAIN_REQUIRED",
    );
    const seen = await rpc("eth_getTransactionByHash", [row.tx_hash]);
    if (seen !== null) {
      check(
        typeof seen === "object" && "hash" in seen && seen.hash === row.tx_hash,
        "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED",
      );
      return row.tx_hash;
    }
    this.current(order, request, row.tx_hash);
    await checkAllowance(order, step, rpc);
    const simulation = await rpc("eth_call", [
      {
        from: terms.payer,
        to: tx.to,
        data: tx.data,
        gas: "0x" + tx.gasLimit.toString(16),
        value: "0x" + tx.value.toString(16),
      },
      "pending",
    ]);
    check(
      typeof simulation === "string" &&
        /^0x[0-9a-fA-F]{64}$/.test(simulation) &&
        (step === "approve"
          ? BigInt(simulation) === 1n
          : BigInt(simulation) > 0n),
      "BULL_WALLET_SIMULATION_FAILED",
    );
    const current = this.must(orderId, step);
    this.current(current.order, current.request, current.row.tx_hash);
    check(current.request.request_id === request.request_id && current.row.signed === row.signed &&
      current.row.tx_hash === row.tx_hash, "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    this.allowed(mandate, current.request);
    const submitWithinFeeBound = this.mandateMethod(mandate, "submitWithinFeeBound");
    const result = await submitWithinFeeBound.call(
      mandate,
      Object.freeze({ ...current.request }),
      row.signed,
    );
    check(
      typeof result === "string" && result.toLowerCase() === row.tx_hash,
      "BULL_ORIGINAL_BROADCAST_HASH_REQUIRED",
    );
    return row.tx_hash;
  }
}
