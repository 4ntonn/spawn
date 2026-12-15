import { Transaction } from "ethers/transaction";
import { z } from "zod";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import type { BullOrder, BullFundedOrderStore } from "./bull-funded-order";
import { idSchema } from "./contracts";
import type { BullBuyerWalletRequest } from "./bull-base-buyer-wallet";
import type { BullBaseAttestationRequest } from "./bull-base-attestation";
import type { BullBaseSettlementRequest } from "./bull-base-settlement-signed";
import type { BullBaseCreditRequest } from "./bull-base-credit-wallet";

type Request = BullBuyerWalletRequest | BullBaseAttestationRequest | BullBaseSettlementRequest | BullBaseCreditRequest;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/);
const uint = z.string().regex(/^(0|[1-9]\d{0,77})$/).transform(v => BigInt(v)).refine(n => n < (1n << 256n));
const scopeSchema = z.object({
  grantId: id, ownerId: idSchema, installationId: idSchema, hostId: id, epoch: z.number().int().nonnegative().safe(),
  requestId: digest, orderDigest: digest, wallet: address, enrollmentRef: digest, approvalRef: digest,
  expiresAtMs: z.number().int().positive().safe(),
});
export type BaseBullSigningScope = z.infer<typeof scopeSchema>;
export interface BaseBullSigningAuthority<Subject> {
  /** Trusted server resolver. Authenticate subject, verify an explicit exact-request
   * sign-only owner approval, current installation epoch and enrolled wallet.
   * Resolve again on every use; never accept client-supplied scope or credentials. */
  resolve(subject: Subject, grantId: string, request: Readonly<Request>): BaseBullSigningScope | null;
  /** Authenticate the original owner or its independently approved revocation principal.
   * Revocation must be possible even after the signing grant expires. */
  canRevoke(subject: Subject, scope: Readonly<BaseBullSigningScope>): boolean;
}
const phaseSchema = z.enum(["approve", "fund", "attest", "release", "refund", "claim"]);
const pinSchema = z.object({
  scope: scopeSchema, orderId: idSchema, role: z.enum(["buyer", "seller", "arbiter"]), phase: phaseSchema,
  principalMicro: z.string().regex(/^[1-9]\d{0,77}$/), asset: address,
  requestFeeWei: z.string().regex(/^(0|[1-9]\d{0,77})$/),
  orderFeeCeilingWei: z.string().regex(/^(0|[1-9]\d{0,77})$/),
});
type Pin = z.infer<typeof pinSchema>;
type Row = { grant_id: string; request_id: string; expires_at_ms: number; pin: string; pin_digest: string; revoked_at_ms: number | null };
function check(ok: unknown, code = "BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED"): asserts ok { assert(ok, code, 409); }

function parseGrantId(grantId: unknown): string {
  check(typeof grantId === "string" && id.safeParse(grantId).success);
  return grantId;
}

function snapshotRequest(raw: unknown): Request {
  let isArray: boolean;
  try {
    isArray = Array.isArray(raw);
  } catch {
    throw new DomainError("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", 409);
  }
  check(raw !== null && typeof raw === "object" && !isArray);
  const snap: Record<string, unknown> = {};
  let keys: (string | symbol)[];
  try { keys = Reflect.ownKeys(raw); } catch {
    throw new DomainError("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", 409);
  }
  for (const key of keys) {
    check(typeof key === "string");
    let desc: PropertyDescriptor | undefined;
    try { desc = Object.getOwnPropertyDescriptor(raw, key); } catch {
      throw new DomainError("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", 409);
    }
    check(desc && desc.enumerable && "value" in desc);
    Object.defineProperty(snap, key, { value: desc.value, enumerable: true, writable: true, configurable: true });
  }
  return snap as Request;
}

function binding(order: BullOrder, request: Request, now: number) {
  const terms = order.terms;
  const { request_id, ...body } = request;
  check(digest.safeParse(request_id).success && hash(body) === request_id && request.order_id === terms.order_id &&
    request.order_digest === order.order_digest && hash(terms) === order.order_digest &&
    terms.chain === "base" && terms.chain_id === 8453 && request.max_gas_cost_wei === terms.max_gas_cost_wei);
  const tx = Transaction.from(request.unsigned_transaction);
  check(tx.type === 2 && tx.chainId === 8453n && tx.to && !tx.isSigned() && tx.accessList?.length === 0 &&
    tx.unsignedSerialized === request.unsigned_transaction && tx.maxFeePerGas !== null &&
    tx.maxPriorityFeePerGas !== null && tx.maxFeePerGas > 0n && tx.maxPriorityFeePerGas <= tx.maxFeePerGas &&
    tx.gasLimit >= 21000n && Number.isSafeInteger(tx.nonce) && tx.nonce >= 0);
  const fee = tx.gasLimit * tx.maxFeePerGas + uint.parse(request.additional_fee_bound_wei);
  check(fee <= uint.parse(terms.max_gas_cost_wei));
  let phase: z.infer<typeof phaseSchema>, role: Pin["role"];
  const beforeExpiry = Math.floor(now / 1000) < terms.expires_at_seconds;
  const locked = order.lock && order.lock.transaction_hash === order.funding_tx;
  if ("step" in request) {
    check((request.step === "approve" || request.step === "fund") && beforeExpiry &&
      Math.floor(now / 1000) < request.quote_expiry_seconds && !order.lock &&
      (order.status === "funding_intent" || order.status === "funding_submitted"));
    phase = request.step; role = "buyer";
    check(tx.to.toLowerCase() === (phase === "approve" ? terms.token : terms.contract));
  } else {
    check(locked && order.lock?.agreement_id === request.agreement_id &&
      request.funding_transaction_hash === order.funding_tx && tx.to.toLowerCase() === terms.contract &&
      tx.value === 0n && !order.terminal);
    const prior = uint.parse(request.prior_gas_bound_wei);
    check(prior + fee === uint.parse(request.aggregate_gas_bound_wei) && prior + fee <= uint.parse(terms.max_gas_cost_wei));
    if (request.schema === "spawn.bull-base-credit-wallet-request.v1") {
      const credit = order.deferred_credit, intent = order.settlement_intent;
      check(credit && intent && order.status === "settlement_intent" && order.settlement_check === "credit_unclaimed" &&
        request.credit_digest === hash(credit) && request.settlement_transaction_hash === intent.transaction_hash &&
        credit.receipt.transaction_hash === intent.transaction_hash && request.token === terms.token &&
        request.amount_micro === terms.amount_micro && request.destination === request.sender &&
        credit.receipt.recipient === request.sender && uint.parse(request.claim_gas_bound_wei) === fee);
      role = intent.kind === "release" ? "seller" : "buyer"; phase = "claim";
    } else if (request.schema === "spawn.bull-base-attestation-wallet-request.v1") {
      check(beforeExpiry && !order.deferred_credit && !order.settlement_intent && order.status === "reviewed" &&
        uint.parse(request.attestation_gas_bound_wei) === fee);
      role = "arbiter"; phase = "attest";
    } else if (request.schema === "spawn.bull-base-settlement-wallet-request.v1") {
      check(!order.deferred_credit && uint.parse(request.settlement_gas_bound_wei) === fee &&
        (!order.settlement_intent || order.settlement_intent.kind === request.kind));
      phase = request.kind;
      if (phase === "release") {
        check(beforeExpiry && (order.status === "reviewed" || order.status === "settlement_intent"));
        role = "arbiter";
      } else {
        check(phase === "refund" && Math.floor(now / 1000) > terms.expires_at_seconds);
        role = "buyer";
      }
    } else throw new DomainError("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", 409);
  }
  if (role === "arbiter") {
    const review = order.review;
    check(review?.decision === "accept" && review.order_digest === order.order_digest &&
      review.arbiter === terms.arbiter && order.delivery && hash(review.delivery) === hash(order.delivery) &&
      review.owner_id !== order.approvals.buyer.owner_id && review.owner_id !== order.approvals.seller.owner_id &&
      "review_digest" in request && request.review_digest === hash(review) && request.review_receipt_id === review.receipt_id &&
      request.sender === terms.arbiter);
    return { phase, role, ownerId: review.owner_id, wallet: terms.arbiter, installationId: null, fee };
  }
  const approval = order.approvals[role];
  const wallet = role === "buyer" ? terms.payer : terms.payee;
  const installationId = role === "buyer" ? terms.buyer_installation : terms.seller_installation;
  check(approval.role === role && approval.wallet === wallet && approval.installation_id === installationId &&
    approval.order_digest === order.order_digest && request.sender === wallet);
  return { phase, role, ownerId: approval.owner_id, wallet, installationId, fee };
}

/** An exact-request sign-only mandate registry, not a wallet, signer, broadcaster,
 * fee-enforcing transport or new approval issuer. Use an independently
 * committed authority database: wallet rollback must never undo revocation.
 * The host must serialize current authority checks and sign-only dispatch;
 * distinct databases do not themselves establish a distributed ordering fence.
 * The existing journals still validate the
 * exact calldata, lifecycle, nonce and cumulative reservations. */
export class BaseBullSigningMandates<Subject> {
  constructor(private sql: SqlLike, private atomic: <T>(fn: () => T) => T,
    private orders: Pick<BullFundedOrderStore, "read">, private authority: BaseBullSigningAuthority<Subject>,
    private now = Date.now, walletSql: SqlLike) {
    check(sql !== walletSql &&
      rows(sql, "SELECT name FROM sqlite_master WHERE type='table' AND name='bull_funded_orders'").length === 0 &&
      rows(walletSql, "SELECT name FROM sqlite_master WHERE type='table' AND name='bull_funded_orders'").length === 1 &&
      rows(walletSql, "SELECT name FROM sqlite_master WHERE type='table' AND name='bull_base_sign_only_mandates_v1'").length === 0,
      "BULL_WALLET_INDEPENDENT_MANDATE_STORAGE_REQUIRED");
    sql.exec("CREATE TABLE IF NOT EXISTS bull_base_sign_only_mandates_v1 (grant_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, expires_at_ms INTEGER NOT NULL, pin TEXT NOT NULL, pin_digest TEXT NOT NULL, revoked_at_ms INTEGER)");
    sql.exec("CREATE INDEX IF NOT EXISTS bull_base_sign_only_request_v1 ON bull_base_sign_only_mandates_v1(request_id)");
  }
  private read(grantId: string) {
    const row = rows<Row>(this.sql, "SELECT * FROM bull_base_sign_only_mandates_v1 WHERE grant_id=?", grantId)[0];
    if (!row) return null;
    try {
      const raw = JSON.parse(row.pin);
      const pin = pinSchema.parse(raw);
      if (hash(raw) !== hash(pin) || hash(pin) !== row.pin_digest || pin.scope.grantId !== grantId ||
        pin.scope.requestId !== row.request_id || pin.scope.expiresAtMs !== row.expires_at_ms ||
        (row.revoked_at_ms !== null && (!Number.isSafeInteger(row.revoked_at_ms) || row.revoked_at_ms <= 0))) throw Error();
      return { row, pin };
    } catch { throw new DomainError("BULL_WALLET_MANDATE_CORRUPT", 500); }
  }
  private nowMs(): number {
    check(typeof this.now === "function");
    let ms: unknown;
    try {
      ms = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", 409);
    }
    check(typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0);
    return ms;
  }
  private resolve(subject: Subject, grantId: string, request: Request): Pin {
    const validGrantId = parseGrantId(grantId);
    const snap = snapshotRequest(request);
    const initial = this.orders.read(snap.order_id);
    check(initial);
    binding(initial, snap, this.nowMs());
    const scope = scopeSchema.parse(this.authority.resolve(subject, validGrantId, Object.freeze({ ...snap })));
    const order = this.orders.read(snap.order_id);
    check(order && hash(order) === hash(initial));
    const now = this.nowMs();
    const expected = binding(order, snap, now);
    check(scope.grantId === validGrantId && scope.requestId === snap.request_id && scope.orderDigest === order.order_digest &&
      scope.ownerId === expected.ownerId && scope.wallet === expected.wallet && scope.expiresAtMs > now &&
      (expected.installationId !== null ? scope.installationId === expected.installationId :
        scope.installationId !== order.terms.buyer_installation && scope.installationId !== order.terms.seller_installation));
    return pinSchema.parse({ scope, orderId: order.terms.order_id, role: expected.role, phase: expected.phase,
      principalMicro: order.terms.amount_micro, asset: order.terms.token, requestFeeWei: expected.fee.toString(),
      orderFeeCeilingWei: order.terms.max_gas_cost_wei });
  }
  /** Retain an independently approved exact grant; no renewal by replay.
   * A newly approved grant ID for the SAME request may follow revocation/expiry.
   * This cannot replace the original journal request or nonce. */
  retain(subject: Subject, grantId: string, request: Request) {
    try {
      // Resolve outside any authority write transaction. Revocation performed
      // by a trusted callback must commit even if this admission is denied.
      const pin = this.resolve(subject, grantId, request);
      return this.atomic(() => {
        const old = this.read(grantId);
        if (old) {
          check(old.row.revoked_at_ms === null && old.row.expires_at_ms > this.nowMs() && hash(old.pin) === hash(pin));
          return { grantId, requestId: pin.scope.requestId, state: "active" as const };
        }
        for (const candidate of rows<{grant_id: string}>(this.sql,
          "SELECT grant_id FROM bull_base_sign_only_mandates_v1 WHERE request_id=?", pin.scope.requestId)) {
          const previous = this.read(candidate.grant_id)!;
          check(previous.row.revoked_at_ms !== null || previous.row.expires_at_ms <= this.nowMs(), "BULL_WALLET_ORIGINAL_MANDATE_ACTIVE");
        }
        this.sql.exec("INSERT INTO bull_base_sign_only_mandates_v1(grant_id,request_id,expires_at_ms,pin,pin_digest) VALUES(?,?,?,?,?)",
          grantId, pin.scope.requestId, pin.scope.expiresAtMs, JSON.stringify(pin), hash(pin));
        return { grantId, requestId: pin.scope.requestId, state: "active" as const };
      });
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", 409);
    }
  }
  /** Supply only to existing sign-only journal calls, never to submission.
   * The returned object has no signOnly or submitWithinFeeBound implementation. */
  signOnlyAuthority(subject: Subject, grantId: string) {
    return Object.freeze({ allows: (request: Readonly<Request>) => this.verifiedScope(subject, grantId, request) !== null });
  }
  /** Host-private current exact scope, sharing the retained-grant fence of allows.
   * Not a submission permit; never cache across awaits. */
  verifiedScope(subject: Subject, grantId: string, request: Readonly<Request>): Readonly<BaseBullSigningScope> | null {
    try {
      const validGrantId = parseGrantId(grantId);
      const retained = this.read(validGrantId);
      if (!retained || retained.row.revoked_at_ms !== null || retained.row.expires_at_ms <= this.nowMs()) return null;
      const current = this.resolve(subject, validGrantId, request);
      return this.atomic(() => {
        const latest = this.read(validGrantId);
        return latest !== null && latest.row.revoked_at_ms === null && latest.row.expires_at_ms > this.nowMs() &&
          latest.row.pin_digest === retained.row.pin_digest && hash(current) === hash(latest.pin)
          ? Object.freeze({ ...latest.pin.scope }) : null;
      });
    } catch { return null; }
  }
  revoke(subject: Subject, grantId: string) {
    const validGrantId = parseGrantId(grantId);
    return this.atomic(() => {
      const retained = this.read(validGrantId);
      check(retained);
      let allowed = false;
      try {
        allowed = this.authority.canRevoke(subject, Object.freeze({ ...retained.pin.scope })) === true;
      } catch (error) {
        if (error instanceof DomainError) throw error;
        throw new DomainError("BULL_WALLET_SIGN_ONLY_MANDATE_REQUIRED", 409);
      }
      check(allowed);
      if (retained.row.revoked_at_ms === null) {
        const revokedAtMs = this.nowMs();
        this.sql.exec("UPDATE bull_base_sign_only_mandates_v1 SET revoked_at_ms=? WHERE grant_id=?", revokedAtMs, validGrantId);
      }
      return { grantId: validGrantId, requestId: retained.row.request_id, state: "revoked" as const };
    });
  }
}
