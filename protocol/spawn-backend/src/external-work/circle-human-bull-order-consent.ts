import { z } from "zod";
import { verifyMessage } from "ethers/hash";
import { assert, DomainError, hash, rows, type SqlLike } from "../common";
import { idSchema } from "./contracts";
import { bullHireChains } from "./bull-hire";
import type { BullFundedTerms } from "./bull-funded-order";
import type { CircleHumanWalletProvisioning } from "./circle-human-wallet";
import { circleUserJson, object } from "./circle-user-http";

const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const v4 = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const address = z.string().regex(/^0x[0-9a-f]{40}$/).refine(v => v !== "0x" + "0".repeat(40));
const uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/);
const seconds = z.number().int().positive().safe();
const role = z.enum(["buyer", "seller"]);
const signature = z.string().regex(/^0x[0-9a-fA-F]{130}$/);
const inputSchema = z.object({
  role, installation_id: idSchema,
  order: z.object({ conversation_id: idSchema, quote_id: digest }).strict(),
}).strict();
export type CircleBullQuotedApprovalInput = z.infer<typeof inputSchema>;

// This is only a shape/binding check. The trusted native quote/approval service
// owns selection, fee-quote verification and the exact message formatter.
const termsSchema = z.object({
  schema: z.literal("spawn.bull-funded-order.v1"), provider: z.literal("bull"), template: z.literal("arbiter_escrow"),
  order_id: idSchema, conversation_id: idSchema, transcript_hash: digest,
  buyer_installation: idSchema, seller_installation: idSchema, service_revision: digest,
  peer_request_digest: digest.optional(), deliverable_digest: digest, criteria_digest: digest,
  chain: z.literal("base"), chain_id: z.literal(8453), contract: z.literal(bullHireChains.base.agreement),
  token: z.literal(bullHireChains.base.token), currency: z.literal("usdc"), amount_micro: uint,
  payer: address, payee: address, arbiter: address, preview_commitment: digest,
  max_protocol_fee_wei: uint, max_gas_cost_wei: uint, expires_at_seconds: seconds,
  commitment: digest, terms_hash: z.string().regex(/^0x[0-9a-f]{64}$/), quote_commitment: digest.optional(),
  fee_quote: z.object({ fee_wei: uint, expires_at_seconds: seconds, signature }).strict().optional(),
}).strict();
const previewSchema = z.object({
  order_id: idSchema, order_digest: digest, role,
  message: z.string().min(1).max(32768), terms: termsSchema,
  deliverable: z.string().min(1).max(32768), acceptance_criteria: z.array(z.string().min(1).max(32768)).min(1).max(100),
}).strict();
// min(1) alone accepts a preview that renders as nothing (zero-width,
// braille blank, interlinear annotation, Egyptian format controls): the
// human would sign a blank message for a blank deliverable. Enforced only
// when a new pin is claimed in create(), so an exact replay of a pin stored
// before this rule still returns its original summary instead of stranding.
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleText = (value: string) => value.replace(BLANK_RENDERING, "").trim().length > 0;
const nativeSchema = z.object({
  ownerId: idSchema, projectId: idSchema, epoch: z.number().int().nonnegative().safe(), approval: previewSchema,
}).strict();
export type CircleBullNativeChallenge = Omit<z.infer<typeof nativeSchema>, "approval"> & {
  approval: Omit<z.infer<typeof previewSchema>, "terms"> & { terms: { -readonly [K in keyof BullFundedTerms]: BullFundedTerms[K] } };
};
const receiptSchema = z.object({ order_id: idSchema, order_digest: digest, role, receipt_id: idSchema }).strict();
export type CircleBullNativeReceipt = z.infer<typeof receiptSchema>;
export type CircleBullOriginalApproval = CircleBullNativeChallenge & { input: CircleBullQuotedApprovalInput };

/** Private, trusted native service calls, never browser-supplied implementations.
 * challenge delegates the existing native approval preview and adds its current
 * canonical owner/project/installation epoch. It must reauthorize after awaits.
 * approve invokes the existing verifier and rechecks session/epoch at its write;
 * it must not treat a caller's old preview as current approval authority.
 * Neither callback may retry mutations, sign a message, or submit a transaction.
 *
 * Optional lookup is READ ONLY and is independently authenticated for the same
 * owner/project after expiry. It verifies the native row's original quote,
 * message, historical epoch and stored signature, then reauthorizes and rechecks
 * row snapshots after awaits. Absence/mismatch must not authorize another apply.
 * This interface does not mount or implement that native capability. */
export interface CircleBullNativeApprovalHost<Subject> {
  challenge(subject: Subject, input: Readonly<CircleBullQuotedApprovalInput>): Promise<CircleBullNativeChallenge>;
  approve(subject: Subject, input: CircleBullQuotedApprovalInput & { signature: string }): Promise<CircleBullNativeReceipt>;
  lookupOriginalReceipt?(subject: Subject, original: Readonly<CircleBullOriginalApproval>): Promise<CircleBullNativeReceipt | null>;
}

const enrollmentSchema = z.object({
  ownerId: idSchema, projectId: idSchema, providerAccountRef: idSchema, providerUserId: v4,
  walletId: uuid, walletSetId: uuid, walletAddress: address, blockchain: z.literal("EVM"),
  accountType: z.literal("EOA"), enrollmentRef: digest, spendingAuthorized: z.literal(false),
}).strict();
const pinSchema = nativeSchema.extend({
  schema: z.literal("spawn.bull-circle-order-consent.v1"), input: inputSchema,
  enrollment: enrollmentSchema, traceId: v4,
}).strict();
type Pin = z.infer<typeof pinSchema>;
type Enrollment = z.infer<typeof enrollmentSchema>;
type Bound<Subject> = Parameters<Parameters<CircleHumanWalletProvisioning<Subject>["withVerifiedBoundSession"]>[1]>[0];
const states = z.enum(["reserved", "awaiting_provider", "awaiting_user", "signature_retained", "native_outcome_unknown", "approved"]);
const rowSchema = z.object({
  operation_key: digest, request_id: digest, pin: z.string(), state: states,
  challenge_id: uuid.nullable(), signature: signature.nullable(), receipt: z.string().nullable(),
}).strict();
type Row = z.infer<typeof rowSchema>;
type Saved = { row: Row; pin: Pin; receipt: CircleBullNativeReceipt | null };
const prefix = "BULL_CIRCLE_ORDER_CONSENT_";
function check(ok: unknown, code = "ORIGINAL_REQUIRED"): asserts ok { assert(ok, prefix + code, 409); }
function parseInput(raw: unknown): CircleBullQuotedApprovalInput {
  const parsed = inputSchema.safeParse(raw);
  check(parsed.success);
  return parsed.data;
}
function parseEnrollment(raw: unknown): Enrollment {
  const parsed = enrollmentSchema.safeParse(raw);
  check(parsed.success, "NATIVE_BINDING_MISMATCH");
  return parsed.data;
}
function operationKey(ownerId: string, projectId: string, input: CircleBullQuotedApprovalInput) {
  return hash({ schema: "spawn.bull-circle-order-consent-key.v1", ownerId, projectId, input });
}
function nativePart(pin: Pin): CircleBullNativeChallenge {
  return { ownerId: pin.ownerId, projectId: pin.projectId, epoch: pin.epoch, approval: pin.approval };
}
function binding(value: CircleBullNativeChallenge, input: CircleBullQuotedApprovalInput, enrollment: Enrollment) {
  const a = value.approval, t = a.terms;
  // The human must never be asked to sign a self-dealing or empty escrow:
  // distinct installations and wallets, neither wallet naming the pinned
  // token/agreement deployment, and a positive principal, as the Bull hire
  // and x402 offer bindings already require.
  check(value.ownerId === enrollment.ownerId && value.projectId === enrollment.projectId &&
    a.role === input.role && a.order_id === t.order_id && a.order_digest === hash(t) && a.order_digest === input.order.quote_id &&
    t.conversation_id === input.order.conversation_id &&
    t.buyer_installation !== t.seller_installation &&
    // Compare wallets case-insensitively and require a plain decimal
    // principal, so a checksummed twin or a hex/non-numeric amount can
    // never slip past (or throw raw) even if a caller bypasses the schema.
    new Set([t.payer, t.payee, t.arbiter].map(wallet => wallet.toLowerCase())).size === 3 &&
    [t.payer, t.payee, t.arbiter].every(wallet =>
      wallet.toLowerCase() !== t.token.toLowerCase() && wallet.toLowerCase() !== t.contract.toLowerCase()) &&
    /^(0|[1-9][0-9]*)$/.test(t.amount_micro) && BigInt(t.amount_micro) > 0n &&
    input.installation_id === (input.role === "buyer" ? t.buyer_installation : t.seller_installation) &&
    enrollment.walletAddress === (input.role === "buyer" ? t.payer : t.payee), "NATIVE_BINDING_MISMATCH");
}
function verifySignature(pin: Pin, value: string) {
  try {
    signature.parse(value);
    // Match the native EIP-191 verifier: exactly 65 bytes, low-s, recovery 0/1
    // or 27/28. In particular, do not decode a textual "0x..." message as bytes.
    const v = Number.parseInt(value.slice(-2), 16);
    const s = BigInt("0x" + value.slice(66, 130));
    if (![0, 1, 27, 28].includes(v) || s <= 0n ||
      s > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n ||
      verifyMessage(pin.approval.message, value).toLowerCase() !== pin.enrollment.walletAddress) throw Error();
  } catch { throw new DomainError(prefix + "SIGNATURE_MISMATCH", 409); }
}
function verifiedReceipt(pin: Pin, raw: unknown) {
  const result = receiptSchema.safeParse(raw);
  check(result.success && result.data.order_id === pin.approval.order_id && result.data.order_digest === pin.approval.order_digest &&
    result.data.role === pin.input.role && result.data.receipt_id === "bull_approval_" + hash(pin.approval.message).slice(7), "NATIVE_RECEIPT_MISMATCH");
  return result.data;
}

/** One original off-chain commercial consent, not a financial signing mandate
 * or a native approval ledger. Keep this journal in host-owned durable SQLite
 * with synchronous transactions shared by every process. No arbitrary message,
 * transaction-signing, broadcasting, or raw-signature read API is provided. */
export class CircleHumanBullOrderConsent<Subject> {
  constructor(private sql: SqlLike, private atomic: <T>(fn: () => T) => T,
    private wallets: CircleHumanWalletProvisioning<Subject>, private native: CircleBullNativeApprovalHost<Subject>,
    private now = Date.now) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_circle_order_consents_v1 (
      operation_key TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, pin TEXT NOT NULL, state TEXT NOT NULL,
      challenge_id TEXT UNIQUE, signature TEXT, receipt TEXT
    )`);
  }
  private read(key: string): Saved | null {
    const raw = rows<Row>(this.sql, "SELECT * FROM bull_circle_order_consents_v1 WHERE operation_key=?", key)[0];
    if (!raw) return null;
    try {
      const row = rowSchema.parse(raw), pin = pinSchema.parse(JSON.parse(row.pin));
      if (row.operation_key !== key || operationKey(pin.ownerId, pin.projectId, pin.input) !== key || hash(pin) !== row.request_id) throw Error();
      binding(pin, pin.input, pin.enrollment);
      const hasChallenge = !["reserved", "awaiting_provider"].includes(row.state);
      const hasSignature = ["signature_retained", "native_outcome_unknown", "approved"].includes(row.state);
      if ((row.challenge_id !== null) !== hasChallenge || (row.signature !== null) !== hasSignature ||
        (row.receipt !== null) !== (row.state === "approved")) throw Error();
      if (row.signature !== null) verifySignature(pin, row.signature);
      const receipt = row.receipt === null ? null : verifiedReceipt(pin, JSON.parse(row.receipt));
      return { row, pin, receipt };
    } catch { throw new DomainError(prefix + "CORRUPT", 500); }
  }
  private match(saved: Saved, bound: Bound<Subject>) {
    bound.assertCurrent();
    check(hash(saved.pin.enrollment) === hash(bound.enrollment));
  }
  private original(saved: Saved) {
    const latest = this.read(saved.row.operation_key);
    check(latest && latest.row.request_id === saved.row.request_id);
    return latest;
  }
  private summary(saved: Saved) {
    return { requestId: saved.row.request_id, state: saved.row.state, orderId: saved.pin.approval.order_id,
      orderDigest: saved.pin.approval.order_digest, role: saved.pin.input.role, receipt: saved.receipt,
      spendingAuthorized: false as const };
  }
  private nowMs(): number {
    let now: unknown;
    try {
      check(typeof this.now === "function", "EXPIRED");
      now = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(prefix + "EXPIRED", 409);
    }
    check(typeof now === "number" && Number.isSafeInteger(now) && now > 0, "EXPIRED");
    return now;
  }
  private unexpired(value: CircleBullNativeChallenge) {
    const t = value.approval.terms;
    check(Math.floor(this.nowMs() / 1000) < Math.min(t.expires_at_seconds, t.fee_quote?.expires_at_seconds ?? t.expires_at_seconds), "EXPIRED");
  }
  /** Bound native reads/writes too. The once-claimed apply remains unknown on
   * timeout; a late authenticated receipt may still be recorded by its task. */
  private async bounded<T>(work: Promise<T>, code: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DomainError(prefix + code, 503)), 15_000);
      })]);
    } finally { clearTimeout(timer); }
  }
  private async challenge(subject: Subject, input: CircleBullQuotedApprovalInput) {
    let value: unknown;
    try { value = await this.bounded(this.native.challenge(subject, structuredClone(input)), "NATIVE_READ_UNAVAILABLE"); }
    catch { throw new DomainError(prefix + "NATIVE_READ_UNAVAILABLE", 503); }
    const parsed = nativeSchema.safeParse(value);
    check(parsed.success, "NATIVE_BINDING_MISMATCH");
    this.unexpired(parsed.data);
    return parsed.data;
  }
  private async current(subject: Subject, input: CircleBullQuotedApprovalInput, expected: CircleBullNativeChallenge, bound: Bound<Subject>) {
    bound.assertCurrent();
    const current = await this.challenge(subject, input);
    bound.assertCurrent();
    binding(current, input, parseEnrollment(bound.enrollment));
    check(hash(current) === hash(expected), "NATIVE_BINDING_MISMATCH");
  }
  private async live<T>(subject: Subject, raw: CircleBullQuotedApprovalInput,
    fn: (input: CircleBullQuotedApprovalInput, initial: CircleBullNativeChallenge, bound: Bound<Subject>) => Promise<T>) {
    const input = parseInput(raw);
    const initial = await this.challenge(subject, input);
    return this.wallets.withVerifiedBoundSession(subject, async bound => {
      binding(initial, input, parseEnrollment(bound.enrollment));
      await this.current(subject, input, initial, bound);
      const result = await fn(input, initial, bound);
      await this.current(subject, input, initial, bound);
      return result;
    });
  }
  private async historical<T>(subject: Subject, raw: CircleBullQuotedApprovalInput,
    fn: (saved: Saved | null, bound: Bound<Subject>) => Promise<T>) {
    const input = parseInput(raw);
    return this.wallets.withVerifiedBoundSession(subject, async bound => {
      const e = parseEnrollment(bound.enrollment);
      const saved = this.read(operationKey(e.ownerId, e.projectId, input));
      if (saved) this.match(saved, bound);
      const result = await fn(saved, bound);
      bound.assertCurrent();
      return result;
    });
  }
  private async afterIo(subject: Subject, saved: Saved, bound: Bound<Subject>) {
    await bound.refresh();
    await this.current(subject, saved.pin.input, nativePart(saved.pin), bound);
    this.match(this.original(saved), bound);
  }
  private retainReceipt(saved: Saved, raw: unknown) {
    const receipt = verifiedReceipt(saved.pin, raw);
    return this.atomic(() => {
      const latest = this.original(saved);
      check(latest.row.state === "native_outcome_unknown" || latest.row.state === "approved");
      if (latest.receipt) check(hash(latest.receipt) === hash(receipt), "NATIVE_RECEIPT_MISMATCH");
      else this.sql.exec("UPDATE bull_circle_order_consents_v1 SET state='approved',receipt=? WHERE operation_key=?",
        JSON.stringify(receipt), saved.row.operation_key);
      return this.original(saved);
    });
  }
  /** Exactly one original POST. A missing/ambiguous response is permanently
   * held: Circle's current REST schema does not establish a safe retry key. */
  create(subject: Subject, raw: CircleBullQuotedApprovalInput) {
    return this.live(subject, raw, async (input, initial, bound) => {
      const e = parseEnrollment(bound.enrollment), key = operationKey(e.ownerId, e.projectId, input);
      const claimed = this.atomic(() => {
        bound.assertCurrent(); this.unexpired(initial);
        let saved = this.read(key);
        if (!saved) {
          check(
            [initial.approval.message, initial.approval.deliverable, ...initial.approval.acceptance_criteria]
              .every(hasVisibleText),
            "NATIVE_BINDING_MISMATCH",
          );
          const pin: Pin = { ...initial, schema: "spawn.bull-circle-order-consent.v1", input, enrollment: e, traceId: crypto.randomUUID() };
          this.sql.exec("INSERT INTO bull_circle_order_consents_v1(operation_key,request_id,pin,state) VALUES(?,?,?,'reserved')",
            key, hash(pin), JSON.stringify(pin));
          saved = this.read(key)!;
        }
        this.match(saved, bound);
        check(hash(nativePart(saved.pin)) === hash(initial), "NATIVE_BINDING_MISMATCH");
        if (saved.row.state !== "reserved") return { saved, dispatch: false };
        this.sql.exec("UPDATE bull_circle_order_consents_v1 SET state='awaiting_provider' WHERE operation_key=?", key);
        return { saved: this.read(key)!, dispatch: true };
      });
      if (!claimed.dispatch) return this.summary(claimed.saved);
      const saved = claimed.saved;
      const response = await circleUserJson(bound, bound.credentials, "/v1/w3s/user/sign/message", "POST", saved.pin.traceId,
        prefix + "PROVIDER_OUTCOME_UNKNOWN", JSON.stringify({ walletId: e.walletId, message: saved.pin.approval.message, encodedByHex: false }));
      const challengeId = object(response?.data)?.challengeId;
      check(uuid.safeParse(challengeId).success, "PROVIDER_OUTCOME_UNKNOWN");
      // Store the authenticated original response BEFORE checking present
      // eligibility. Revocation/expiry in flight cannot erase its provider ID.
      this.atomic(() => {
        const latest = this.original(saved);
        check(latest.row.state === "awaiting_provider" && latest.row.challenge_id === null);
        check(!rows(this.sql, "SELECT 1 FROM bull_circle_order_consents_v1 WHERE challenge_id=?", challengeId).length);
        this.sql.exec("UPDATE bull_circle_order_consents_v1 SET state='awaiting_user',challenge_id=? WHERE operation_key=?", challengeId, key);
      });
      await this.afterIo(subject, saved, bound);
      return this.summary(this.original(saved));
    });
  }
  /** Only this explicit no-store handoff contains temporary credentials. The
   * trusted UI must execute this exact original ID and relay its own callback;
   * the SDK result itself has no challengeId or provider attestation. */
  async presentation(subject: Subject, raw: CircleBullQuotedApprovalInput) {
    const pending = await this.live(subject, raw, async (input, initial, bound) => {
      const saved = this.read(operationKey(bound.enrollment.ownerId, bound.enrollment.projectId, input));
      check(saved); this.match(saved, bound);
      check(hash(nativePart(saved.pin)) === hash(initial) && saved.row.state === "awaiting_user" && saved.row.challenge_id);
      const response = await circleUserJson(bound, bound.credentials, "/v1/w3s/user/challenges/" + saved.row.challenge_id,
        "GET", crypto.randomUUID(), prefix + "PROVIDER_READ_UNAVAILABLE");
      const challenge = object(object(response?.data)?.challenge);
      check(challenge && challenge.id === saved.row.challenge_id && challenge.type === "SIGN_MESSAGE" && challenge.status === "PENDING" &&
        (challenge.errorCode === undefined || challenge.errorCode === null || challenge.errorCode === 0), "PROVIDER_CHALLENGE_MISMATCH");
      await this.afterIo(subject, saved, bound);
      check(this.original(saved).row.state === "awaiting_user");
      return { saved, handoff: { requestId: saved.row.request_id, challengeId: saved.row.challenge_id, message: saved.pin.approval.message,
        userToken: bound.credentials.userToken, encryptionKey: bound.credentials.encryptionKey, cacheControl: "no-store" as const } };
    });
    // live and the wallet wrapper have finished all awaited checks, including
    // the wrapper's final authorization check. A concurrent completion must not
    // turn an earlier pending snapshot into a reusable credential handoff.
    return this.atomic(() => {
      const latest = this.original(pending.saved);
      check(latest.row.state === "awaiting_user" && latest.row.request_id === pending.handoff.requestId &&
        latest.row.challenge_id === pending.handoff.challengeId);
      return pending.handoff;
    });
  }
  /** Authenticated client relay, never a Circle attestation. A strict success
   * envelope precedes exact EIP-191 recovery; native approve verifies again. */
  async retainResult(subject: Subject, raw: CircleBullQuotedApprovalInput, challengeId: string, sdkResult: unknown) {
    const result = z.object({ type: z.literal("SIGN_MESSAGE"), status: z.literal("COMPLETE"),
      data: z.object({ signature }).strict() }).strict().safeParse(sdkResult);
    check(result.success, "SDK_RESULT_MISMATCH");
    return this.live(subject, raw, async (input, initial, bound) => this.atomic(() => {
      const saved = this.read(operationKey(bound.enrollment.ownerId, bound.enrollment.projectId, input));
      check(saved); this.match(saved, bound);
      check(hash(nativePart(saved.pin)) === hash(initial) && saved.row.challenge_id === challengeId &&
        ["awaiting_user", "signature_retained"].includes(saved.row.state));
      verifySignature(saved.pin, result.data.data.signature);
      if (saved.row.signature !== null) check(saved.row.signature === result.data.data.signature, "SIGNATURE_MISMATCH");
      else this.sql.exec("UPDATE bull_circle_order_consents_v1 SET state='signature_retained',signature=? WHERE operation_key=?",
        result.data.data.signature, saved.row.operation_key);
      return this.summary(this.original(saved));
    }));
  }
  /** One native mutation, with a durable claim before the await. Never repeat
   * approve after an ambiguous reply, including after quote expiry. */
  apply(subject: Subject, raw: CircleBullQuotedApprovalInput) {
    return this.live(subject, raw, async (input, initial, bound) => {
      const claimed = this.atomic(() => {
        const saved = this.read(operationKey(bound.enrollment.ownerId, bound.enrollment.projectId, input));
        check(saved); this.match(saved, bound);
        check(hash(nativePart(saved.pin)) === hash(initial));
        if (saved.row.state === "approved" || saved.row.state === "native_outcome_unknown") return { saved, dispatch: false };
        check(saved.row.state === "signature_retained" && saved.row.signature);
        this.sql.exec("UPDATE bull_circle_order_consents_v1 SET state='native_outcome_unknown' WHERE operation_key=?", saved.row.operation_key);
        return { saved: this.original(saved), dispatch: true };
      });
      if (!claimed.dispatch) return this.summary(claimed.saved);
      const saved = claimed.saved;
      try {
        await this.bounded((async () => {
          const receipt = await this.native.approve(subject, { ...structuredClone(input), signature: saved.row.signature! });
          this.retainReceipt(saved, receipt);
        })(), "NATIVE_OUTCOME_UNKNOWN");
      } catch { throw new DomainError(prefix + "NATIVE_OUTCOME_UNKNOWN", 503); }
      await this.afterIo(subject, saved, bound);
      return this.summary(this.original(saved));
    });
  }
  /** Historical redacted facts, freshly authenticated to the original owner
   * and enrollment. Does not require a new unexpired native challenge. */
  status(subject: Subject, raw: CircleBullQuotedApprovalInput) {
    return this.historical(subject, raw, async saved => saved ? this.summary(saved) : null);
  }
  /** Optional read-only recovery. Missing, unavailable or unmounted native
   * lookup leaves unknown held. It never retries approve or renews authority. */
  reconcile(subject: Subject, raw: CircleBullQuotedApprovalInput) {
    return this.historical(subject, raw, async (saved, bound) => {
      check(saved);
      if (saved.row.state !== "native_outcome_unknown" || !this.native.lookupOriginalReceipt) return this.summary(saved);
      const original: CircleBullOriginalApproval = { ...nativePart(saved.pin), input: saved.pin.input };
      let response: CircleBullNativeReceipt | null;
      try {
        response = await this.bounded(this.native.lookupOriginalReceipt(subject, structuredClone(original)), "NATIVE_READ_UNAVAILABLE");
      } catch {
        bound.assertCurrent();
        return this.summary(this.original(saved));
      }
      // The authenticated original receipt is retained even if this session
      // loses disclosure authority during the read. A null is never proof that
      // approve had no effect, and must not release the once-claim.
      if (response !== null) this.retainReceipt(saved, response);
      await bound.refresh();
      this.match(this.original(saved), bound);
      return this.summary(this.original(saved));
    });
  }
}
