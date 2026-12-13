import { Transaction } from "ethers/transaction";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import type { BullBaseBuyerWalletJournal, BullBuyerWalletRequest } from "./bull-base-buyer-wallet";
import type { BullBaseRpc } from "./bull-base-funding";
import type { BullBuyerStep } from "./bull-base-signed";
import { idSchema } from "./contracts";

/** Resolved from the host's current authenticated session, enrolled Circle
 * user/wallet inventory and exact financial mandate. Never from a callback body.
 * The host must enforce the exact order, installation epoch, mandate scope and expiry. */
export interface CircleBuyerScope {
  ownerId: string;
  installationId: string;
  hostId: string;
  epoch: number;
  mandateId: string;
  providerUserId: string;
  walletId: string;
  walletAddress: string;
  accountType: "EOA";
  blockchain: "EVM";
}
export interface CircleBuyerChallengeAuthority<Subject> {
  resolve(subject: Subject, request: Readonly<BullBuyerWalletRequest>): CircleBuyerScope | null;
}
type Pin = {
  request: BullBuyerWalletRequest;
  scope: CircleBuyerScope;
  traceId: string;
};
type Row = {
  request_id: string;
  pin: string;
  pin_digest: string;
  claimed: number;
  challenge_id: string | null;
  signed: string | null;
  tx_hash: string | null;
};
const digest = (s: unknown): s is string => typeof s === "string" && /^sha256:[0-9a-f]{64}$/.test(s);
const ref = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(s);
const uuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s);
const address = (s: unknown): s is string => typeof s === "string" && /^0x[0-9a-f]{40}$/.test(s) && s !== "0x" + "0".repeat(40);
function check(ok: unknown, code: string): asserts ok { assert(ok, code, 409); }
function ownData(obj: object, key: string): unknown {
  let desc: PropertyDescriptor | undefined;
  try { desc = Object.getOwnPropertyDescriptor(obj, key); } catch {
    throw new DomainError("BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED", 409);
  }
  check(desc && desc.enumerable && "value" in desc, "BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED");
  return desc.value;
}
function scopeShape(s: CircleBuyerScope | null): CircleBuyerScope {
  check(s !== null && typeof s === "object", "BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED");
  const ownerId = ownData(s, "ownerId");
  const installationId = ownData(s, "installationId");
  const hostId = ownData(s, "hostId");
  const epoch = ownData(s, "epoch");
  const mandateId = ownData(s, "mandateId");
  const providerUserId = ownData(s, "providerUserId");
  const walletId = ownData(s, "walletId");
  const walletAddress = ownData(s, "walletAddress");
  const accountType = ownData(s, "accountType");
  const blockchain = ownData(s, "blockchain");
  check(idSchema.safeParse(ownerId).success && idSchema.safeParse(installationId).success &&
    [hostId, mandateId, providerUserId].every(ref) &&
    typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0 && uuid(walletId) && address(walletAddress) &&
    accountType === "EOA" && blockchain === "EVM", "BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED");
  // Select only the documented nonsecret identity fields, never credentials.
  return {
    ownerId: ownerId as string, installationId: installationId as string, hostId: hostId as string,
    epoch, mandateId: mandateId as string, providerUserId: providerUserId as string, walletId,
    walletAddress, accountType, blockchain,
  };
}
function unsigned(request: BullBuyerWalletRequest) {
  const { request_id, ...rest } = request;
  check(digest(request_id) && hash(rest) === request_id && digest(request.order_digest) &&
    idSchema.safeParse(request.order_id).success && ["approve", "fund"].includes(request.step) && address(request.sender) &&
    Number.isSafeInteger(request.quote_expiry_seconds) && request.quote_expiry_seconds > 0 &&
    typeof request.unsigned_transaction === "string" && request.unsigned_transaction.length <= 4098,
    "BULL_CIRCLE_CHALLENGE_REQUEST_MISMATCH");
  let tx: Transaction;
  try {
    tx = Transaction.from(request.unsigned_transaction);
  } catch {
    throw new DomainError("BULL_CIRCLE_CHALLENGE_REQUEST_MISMATCH", 409);
  }
  check(!tx.isSigned() && tx.type === 2 && tx.chainId === 8453n &&
    tx.unsignedSerialized === request.unsigned_transaction, "BULL_CIRCLE_CHALLENGE_REQUEST_MISMATCH");
}
function verifiedSigned(request: BullBuyerWalletRequest, raw: string) {
  try {
    if (typeof raw !== "string" || raw.length > 4098 || !/^0x02(?:[0-9a-fA-F]{2})+$/.test(raw)) throw Error();
    const tx = Transaction.from(raw);
    if (!tx.isSigned() || !tx.hash || tx.serialized !== raw.toLowerCase() ||
      tx.unsignedSerialized !== request.unsigned_transaction ||
      tx.from?.toLowerCase() !== request.sender) throw Error();
    return { signed: tx.serialized, txHash: tx.hash };
  } catch { throw new DomainError("BULL_CIRCLE_CHALLENGE_SIGNATURE_MISMATCH", 409); }
}

/** Host-private journal; share the wallet journal's SQLite storage and atomic
 * transaction implementation across all processes. No network calls, SDK callbacks,
 * raw-signature export, or broadcaster are provided. A lost create response is held.
 * Binding the returned provider ID is a trusted SERVER operation, not a client API.
 * A client-relayed signature proves exact wallet control, not provider attestation. */
export class CircleBuyerChallengeJournal<Subject> {
  constructor(private sql: SqlLike, private atomic: <T>(fn: () => T) => T,
    private buyer: BullBaseBuyerWalletJournal, private authority: CircleBuyerChallengeAuthority<Subject>,
    private now = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_circle_buyer_challenges_v1 (
      request_id TEXT PRIMARY KEY, pin TEXT NOT NULL, pin_digest TEXT NOT NULL,
      claimed INTEGER NOT NULL DEFAULT 0 CHECK(claimed IN (0,1)),
      challenge_id TEXT UNIQUE, signed TEXT, tx_hash TEXT UNIQUE
    )`);
  }
  private nowSeconds(): number {
    let ms: number;
    try {
      ms = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_CIRCLE_CHALLENGE_CLOCK_INVALID", 500);
    }
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) {
      throw new DomainError("BULL_CIRCLE_CHALLENGE_CLOCK_INVALID", 500);
    }
    const seconds = Math.floor(ms / 1000);
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
      throw new DomainError("BULL_CIRCLE_CHALLENGE_CLOCK_INVALID", 500);
    }
    return seconds;
  }
  private resolveAuthority(subject: Subject, request: Readonly<BullBuyerWalletRequest>): CircleBuyerScope {
    let resolved: CircleBuyerScope | null;
    try {
      if (this.authority === null || typeof this.authority !== "object" || typeof this.authority.resolve !== "function") {
        throw new DomainError("BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED", 409);
      }
      resolved = this.authority.resolve(subject, request);
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED", 409);
    }
    return scopeShape(resolved);
  }
  private current(subject: Subject, orderId: string, step: BullBuyerStep) {
    const original = this.buyer.read(orderId, step);
    check(original && original.request.order_id === orderId && original.request.step === step,
      "BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    unsigned(original.request);
    check(this.nowSeconds() < original.request.quote_expiry_seconds,
      "BULL_CIRCLE_CHALLENGE_EXPIRED");
    const scope = this.resolveAuthority(subject, Object.freeze({ ...original.request }));
    check(scope.walletAddress === original.request.sender, "BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED");
    return { ...original, scope };
  }
  private row(requestId: string) {
    const row = rows<Row>(this.sql, "SELECT * FROM bull_circle_buyer_challenges_v1 WHERE request_id=?", requestId)[0];
    if (!row) return null;
    try {
      const pin = JSON.parse(row.pin) as Pin;
      unsigned(pin.request);
      if (hash(pin.scope) !== hash(scopeShape(pin.scope)) || pin.scope.walletAddress !== pin.request.sender ||
        pin.request.request_id !== requestId || row.request_id !== requestId || !uuid(pin.traceId) ||
        hash(pin) !== row.pin_digest || ![0, 1].includes(row.claimed) ||
        (row.challenge_id !== null && (!uuid(row.challenge_id) || row.claimed !== 1)) ||
        (row.signed === null) !== (row.tx_hash === null) ||
        (row.signed !== null && row.challenge_id === null)) throw Error();
      if (row.signed !== null) {
        const verified = verifiedSigned(pin.request, row.signed);
        if (verified.signed !== row.signed || verified.txHash !== row.tx_hash) throw Error();
      }
      return { row, pin };
    } catch { throw new DomainError("BULL_CIRCLE_CHALLENGE_CORRUPT", 500); }
  }
  private match(subject: Subject, orderId: string, step: BullBuyerStep) {
    const current = this.current(subject, orderId, step);
    const saved = this.row(current.request.request_id);
    check(saved && hash(saved.pin.request) === hash(current.request) &&
      hash(saved.pin.scope) === hash(current.scope), "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    return { current, ...saved };
  }
  private summary(saved: { row: Row; pin: Pin }) {
    return { requestId: saved.pin.request.request_id, traceId: saved.pin.traceId,
      challengeId: saved.row.challenge_id, transactionHash: saved.row.tx_hash,
      state: saved.row.tx_hash ? "retained" as const : saved.row.challenge_id ? "awaiting_result" as const :
        saved.row.claimed ? "awaiting_provider" as const : "reserved" as const };
  }
  reserve(subject: Subject, orderId: string, step: BullBuyerStep) {
    return this.atomic(() => {
      const current = this.current(subject, orderId, step);
      const saved = this.row(current.request.request_id);
      if (saved) return this.summary(this.match(subject, orderId, step));
      check(current.transaction_hash === null, "BULL_CIRCLE_ALREADY_SIGNED");
      this.buyer.requireUnsignedSigningRequest(orderId, step, current.request.request_id);
      const pin: Pin = { request: current.request, scope: current.scope, traceId: crypto.randomUUID() };
      this.sql.exec("INSERT INTO bull_circle_buyer_challenges_v1(request_id,pin,pin_digest) VALUES(?,?,?)",
        current.request.request_id, JSON.stringify(pin), hash(pin));
      return this.summary(this.row(current.request.request_id)!);
    });
  }
  /** Trusted server-only provider preflight. No credentials or transaction bytes
   * are exposed. The exact retained scope is rechecked by claimCreate after I/O. */
  providerContext(subject: Subject, orderId: string, step: BullBuyerStep) {
    return this.atomic(() => {
      const { row, pin } = this.match(subject, orderId, step);
      this.buyer.requireUnsignedSigningRequest(orderId, step, row.request_id);
      return { requestId: row.request_id, traceId: pin.traceId, scope: Object.freeze({ ...pin.scope }) };
    });
  }
  /** Only one process receives the exact sign-only call. traceId is a Circle
   * X-Request-Id tracing UUID, NOT proof that retrying the POST is idempotent. */
  claimCreate(subject: Subject, orderId: string, step: BullBuyerStep) {
    return this.atomic(() => {
      const { current, row, pin } = this.match(subject, orderId, step);
      check(current.transaction_hash === null, "BULL_CIRCLE_ALREADY_SIGNED");
      if (row.claimed) return null;
      this.buyer.requireUnsignedSigningRequest(orderId, step, row.request_id);
      this.sql.exec("UPDATE bull_circle_buyer_challenges_v1 SET claimed=1 WHERE request_id=?", row.request_id);
      return { requestId: row.request_id, traceId: pin.traceId,
        body: { walletId: pin.scope.walletId, rawTransaction: pin.request.unsigned_transaction } };
    });
  }
  /** Trusted SERVER receipt recording, never a user route or signing permit.
   * The host must authenticate the exact original POST response and correlate
   * it to the request/trace returned by claimCreate. Do not require current
   * signing authority here: a delayed response must survive expiry, revocation
   * or intervening order state changes. Never call on a guessed/absent response. */
  recordProviderChallenge(orderId: string, step: BullBuyerStep, requestId: string, traceId: string, challengeId: string) {
    return this.atomic(() => {
      check(digest(requestId) && uuid(traceId) && uuid(challengeId), "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
      const saved = this.row(requestId);
      check(saved && saved.row.claimed === 1 && saved.pin.request.order_id === orderId &&
        saved.pin.request.step === step && saved.pin.traceId === traceId,
        "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
      const { row } = saved;
      check(!row.challenge_id || row.challenge_id === challengeId, "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
      check(!rows<Row>(this.sql, "SELECT request_id FROM bull_circle_buyer_challenges_v1 WHERE challenge_id=? AND request_id<>?",
        challengeId, row.request_id).length, "BULL_CIRCLE_CHALLENGE_REUSED");
      if (!row.challenge_id) this.sql.exec("UPDATE bull_circle_buyer_challenges_v1 SET challenge_id=? WHERE request_id=?",
        challengeId, row.request_id);
      return this.summary(this.row(row.request_id)!);
    });
  }
  /** Status/receipt recording are trusted-host operations, not user presentation authority.
   * Check again immediately before the authenticated browser starts the original
   * challenge. An already retained result is never a fresh signing request. */
  authorizePresentation(subject: Subject, orderId: string, step: BullBuyerStep, challengeId: string) {
    return this.atomic(() => {
      const { row } = this.match(subject, orderId, step);
      check(row.challenge_id !== null && row.challenge_id === challengeId && row.signed === null,
        "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
      this.buyer.requireUnsignedSigningRequest(orderId, step, row.request_id);
      return { requestId: row.request_id, challengeId };
    });
  }
  /** Call from a separately authenticated result relay, not an unauthenticated
   * callback. Only the exact bytes and enrolled EOA signature are authoritative;
   * possession of a challenge ID alone proves nothing. */
  retainResult(subject: Subject, orderId: string, step: BullBuyerStep, challengeId: string, signedTransaction: string) {
    return this.atomic(() => {
      const { row, pin } = this.match(subject, orderId, step);
      check(row.challenge_id !== null && row.challenge_id === challengeId, "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
      const result = verifiedSigned(pin.request, signedTransaction);
      check(!row.tx_hash || (row.tx_hash === result.txHash && row.signed === result.signed),
        "BULL_CIRCLE_ORIGINAL_SIGNATURE_REQUIRED");
      if (!row.tx_hash) this.sql.exec("UPDATE bull_circle_buyer_challenges_v1 SET signed=?,tx_hash=? WHERE request_id=?",
        result.signed, result.txHash, row.request_id);
      return this.summary(this.row(row.request_id)!);
    });
  }
  status(subject: Subject, orderId: string, step: BullBuyerStep) {
    return this.atomic(() => this.summary(this.match(subject, orderId, step)));
  }
  /** Hand the exact retained bytes to the existing buyer journal. Its mandate
   * callback re-resolves the installation and order after asynchronous reads.
   * No fresh challenge, sign operation, or submission is performed here. */
  async accept(subject: Subject, orderId: string, step: BullBuyerStep, rpc: BullBaseRpc) {
    const initial = this.atomic(() => this.match(subject, orderId, step));
    check(initial.row.signed && initial.row.tx_hash, "BULL_CIRCLE_ORIGINAL_SIGNATURE_PENDING");
    const txHash = await this.buyer.acceptSignature(orderId, step, initial.row.signed, {
      allows: request => {
        try {
          const latest = this.match(subject, orderId, step);
          return latest.row.pin_digest === initial.row.pin_digest &&
            latest.row.challenge_id === initial.row.challenge_id && latest.row.signed === initial.row.signed &&
            latest.row.tx_hash === initial.row.tx_hash && hash(request) === hash(initial.pin.request);
        } catch { return false; }
      },
    }, rpc);
    check(txHash === initial.row.tx_hash, "BULL_CIRCLE_ORIGINAL_SIGNATURE_REQUIRED");
    return { transactionHash: txHash, source: "challenge_bound_wallet_signature" as const };
  }
}
