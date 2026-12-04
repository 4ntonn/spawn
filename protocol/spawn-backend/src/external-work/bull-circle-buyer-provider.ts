import { assert, DomainError, hash } from "../common";
import type { BullBuyerStep } from "./bull-base-signed";
import type { CircleBuyerChallengeJournal, CircleBuyerScope } from "./bull-circle-buyer-challenge";

const ORIGIN = "https://api.circle.com";
const DEADLINE_MS = 15_000;
const MAX_RESPONSE_BYTES = 32_768;
const uuid = (v: unknown): v is string => typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const credential = (v: unknown): v is string => typeof v === "string" &&
  v.length > 0 && v.length <= 8192 && /^[\x21-\x7e]+$/.test(v);
type ObjectValue = Record<string, unknown>;
function object(v: unknown): ObjectValue | undefined {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as ObjectValue : undefined;
}
type Credentials = { apiKey: string; userToken: string };
export interface CircleBuyerProviderHost<Subject> {
  /** Trusted server session resolver for the exact already-enrolled Circle user.
   * Do not accept browser-provided credentials or cache secrets in the journal.
   * The underlying transport must honor manual redirects and perform no retries. */
  credentials(subject: Subject, scope: Readonly<CircleBuyerScope>): Credentials | null;
  fetch(url: string, init: RequestInit): Promise<Response>;
}
type Result = { requestId: string; state: "reserved" | "awaiting_provider" | "awaiting_result" | "retained" };
function publicResult(row: Result): Result {
  return { requestId: row.requestId, state: row.state };
}

/** Parse a bounded provider response, keeping errors, token material and raw
 * response bytes out of the caller's error/result. A deadline remains terminal
 * even when a supplied transport fails to honor cancellation. */
async function providerJson<Subject>(host: CircleBuyerProviderHost<Subject>, credentials: Credentials,
  path: string, method: "GET" | "POST", traceId: string, body?: string): Promise<ObjectValue> {
  const controller = new AbortController();
  const url = ORIGIN + path;
  const code = method === "POST" ? "BULL_CIRCLE_CHALLENGE_CREATE_UNCERTAIN" : "BULL_CIRCLE_WALLET_READ_UNAVAILABLE";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const work = async () => {
    const response = await host.fetch(url, {
      method, redirect: "manual", cache: "no-store", credentials: "omit", signal: controller.signal,
      headers: { Authorization: "Bearer " + credentials.apiKey, "X-User-Token": credentials.userToken,
        "X-Request-Id": traceId, Accept: "application/json",
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}) },
      ...(body === undefined ? {} : { body }),
    });
    if (controller.signal.aborted || response.redirected || (response.url && response.url !== url) ||
      (response.status !== 200 && !(method === "POST" && response.status === 201)) || !response.body) throw Error();
    const length = response.headers.get("content-length");
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) throw Error();
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0, data = "";
    try {
      for (;;) {
        const part = await reader.read();
        if (controller.signal.aborted) throw Error();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_RESPONSE_BYTES) throw Error();
        data += decoder.decode(part.value, { stream: true });
      }
      const parsed = object(JSON.parse(data + decoder.decode()));
      if (!parsed) throw Error();
      return parsed;
    } finally {
      // Cancel an unfinished body without delaying the bounded caller.
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };
  try {
    return await Promise.race([work(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new Error()); }, DEADLINE_MS);
    })]);
  } catch {
    controller.abort();
    throw new DomainError(code, 503);
  } finally {
    clearTimeout(timer);
  }
}

function requireWallet(data: ObjectValue, scope: Readonly<CircleBuyerScope>) {
  const wallet = object(object(data.data)?.wallet);
  assert(wallet && wallet.id === scope.walletId && wallet.userId === scope.providerUserId &&
    wallet.custodyType === "ENDUSER" && wallet.accountType === "EOA" && wallet.blockchain === "EVM" &&
    wallet.state === "LIVE" && typeof wallet.address === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(wallet.address) && wallet.address.toLowerCase() === scope.walletAddress,
    "BULL_CIRCLE_PROVIDER_WALLET_MISMATCH", 409);
}

/** This host adapter is deliberately sign-only. The caller must separately
 * authenticate the subject, enforce the existing scope/mandate, and enable the
 * exact approved signing ceremony. No public route, SDK invocation, new wallet,
 * transaction execution, settlement or broadcaster is supplied. */
export class CircleBuyerSignOnlyProvider<Subject> {
  constructor(private journal: CircleBuyerChallengeJournal<Subject>, private host: CircleBuyerProviderHost<Subject>) {}

  private credentials(subject: Subject, scope: Readonly<CircleBuyerScope>): Credentials {
    let result: Credentials | null;
    try { result = this.host.credentials(subject, scope); }
    catch { throw new DomainError("BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", 409); }
    assert(result && credential(result.apiKey) && credential(result.userToken), "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", 409);
    return { apiKey: result.apiKey, userToken: result.userToken };
  }

  /** The exact wallet read precedes the durable claim. A failed read permits a
   * read retry, but once claimed, EVERY ambiguous POST stays held forever until
   * the original provider ID is independently recovered. No automatic retry. */
  async create(subject: Subject, orderId: string, step: BullBuyerStep): Promise<Result> {
    const reserved = this.journal.reserve(subject, orderId, step);
    if (reserved.state !== "reserved") return publicResult(reserved);
    const context = this.journal.providerContext(subject, orderId, step);
    const session = this.credentials(subject, context.scope);
    const beforeRead = this.journal.providerContext(subject, orderId, step);
    assert(hash(context) === hash(beforeRead), "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const wallet = await providerJson(this.host, session, "/v1/w3s/wallets/" + context.scope.walletId, "GET", crypto.randomUUID());
    requireWallet(wallet, context.scope);
    const afterRead = this.journal.providerContext(subject, orderId, step);
    assert(hash(context) === hash(afterRead), "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const claim = this.journal.claimCreate(subject, orderId, step);
    if (!claim) return publicResult(this.journal.status(subject, orderId, step));
    assert(claim.requestId === context.requestId && claim.traceId === context.traceId &&
      claim.body.walletId === context.scope.walletId, "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const response = await providerJson(this.host, session, "/v1/w3s/user/sign/transaction", "POST",
      claim.traceId, JSON.stringify(claim.body));
    const challengeId = object(response.data)?.challengeId;
    assert(uuid(challengeId), "BULL_CIRCLE_CHALLENGE_CREATE_UNCERTAIN", 503);
    // Retain the authenticated response even if caller authority expired during I/O.
    this.journal.recordProviderChallenge(orderId, step, claim.requestId, claim.traceId, challengeId);
    return publicResult(this.journal.status(subject, orderId, step));
  }

  /** Explicit presentation is separate from creation and never creates another
   * challenge. Recheck authenticated provider wallet and current journal scope
   * immediately before returning the exact original challenge ID. */
  async presentation(subject: Subject, orderId: string, step: BullBuyerStep) {
    const original = this.journal.status(subject, orderId, step);
    assert(original.state === "awaiting_result" && original.challengeId, "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    this.journal.authorizePresentation(subject, orderId, step, original.challengeId);
    const context = this.journal.providerContext(subject, orderId, step);
    const session = this.credentials(subject, context.scope);
    assert(hash(context) === hash(this.journal.providerContext(subject, orderId, step)),
      "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const wallet = await providerJson(this.host, session, "/v1/w3s/wallets/" + context.scope.walletId, "GET", crypto.randomUUID());
    requireWallet(wallet, context.scope);
    assert(hash(context) === hash(this.journal.providerContext(subject, orderId, step)),
      "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    return this.journal.authorizePresentation(subject, orderId, step, original.challengeId);
  }
}
