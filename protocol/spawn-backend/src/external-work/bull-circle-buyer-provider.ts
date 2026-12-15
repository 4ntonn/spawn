import { assert, DomainError, hash } from "../common";
import {circleUserJson,credential,object,type ObjectValue} from "./circle-user-http";
import type { BullBuyerStep } from "./bull-base-signed";
import type { CircleBuyerChallengeJournal, CircleBuyerScope } from "./bull-circle-buyer-challenge";
import { idSchema } from "./contracts";

const uuid = (v: unknown): v is string => typeof v === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  try { return !Array.isArray(value); }
  catch { return false; }
}
function parseOrderStep(orderId: unknown, step: unknown): { orderId: string; step: BullBuyerStep } {
  assert(typeof orderId === "string" && idSchema.safeParse(orderId).success, "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
  assert(step === "approve" || step === "fund", "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
  return { orderId, step };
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

async function providerJson<Subject>(host:CircleBuyerProviderHost<Subject>,credentials:Credentials,
  path:string,method:"GET"|"POST",traceId:string,body?:string):Promise<ObjectValue>{
  const code=method==="POST"?"BULL_CIRCLE_CHALLENGE_CREATE_UNCERTAIN":"BULL_CIRCLE_WALLET_READ_UNAVAILABLE";
  const data=await circleUserJson(host,credentials,path,method,traceId,code,body);
  assert(data,code,503);return data;
}

function requireWallet(data: ObjectValue, scope: Readonly<CircleBuyerScope>) {
  const wallet = object(object(data.data)?.wallet);
  assert(wallet && wallet.id === scope.walletId && wallet.userId === scope.providerUserId &&
    wallet.custodyType === "ENDUSER" && wallet.accountType === "EOA" && wallet.blockchain === "EVM" &&
    wallet.state === "LIVE" && typeof wallet.address === "string" &&
    /^0x[0-9a-fA-F]{40}$/.test(wallet.address) && wallet.address.toLowerCase() === scope.walletAddress,
    "BULL_CIRCLE_PROVIDER_WALLET_MISMATCH", 409);
}

function ownCredentialField(obj: object, key: "apiKey" | "userToken"): unknown {
  let desc: PropertyDescriptor | undefined;
  try { desc = Object.getOwnPropertyDescriptor(obj, key); }
  catch { throw new DomainError("BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", 409); }
  assert(desc && desc.enumerable && "value" in desc, "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", 409);
  return desc.value;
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
    assert(isPlainRecord(result), "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", 409);
    const apiKey = ownCredentialField(result, "apiKey");
    const userToken = ownCredentialField(result, "userToken");
    assert(credential(apiKey) && credential(userToken), "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED", 409);
    return { apiKey, userToken };
  }

  /** The exact wallet read precedes the durable claim. A failed read permits a
   * read retry, but once claimed, EVERY ambiguous POST stays held forever until
   * the original provider ID is independently recovered. No automatic retry. */
  async create(subject: Subject, orderId: string, step: BullBuyerStep): Promise<Result> {
    const parsed = parseOrderStep(orderId, step);
    const reserved = this.journal.reserve(subject, parsed.orderId, parsed.step);
    if (reserved.state !== "reserved") return publicResult(reserved);
    const context = this.journal.providerContext(subject, parsed.orderId, parsed.step);
    const session = this.credentials(subject, context.scope);
    const beforeRead = this.journal.providerContext(subject, parsed.orderId, parsed.step);
    assert(hash(context) === hash(beforeRead), "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const wallet = await providerJson(this.host, session, "/v1/w3s/wallets/" + context.scope.walletId, "GET", crypto.randomUUID());
    requireWallet(wallet, context.scope);
    const afterRead = this.journal.providerContext(subject, parsed.orderId, parsed.step);
    assert(hash(context) === hash(afterRead), "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const claim = this.journal.claimCreate(subject, parsed.orderId, parsed.step);
    if (!claim) return publicResult(this.journal.status(subject, parsed.orderId, parsed.step));
    assert(claim.requestId === context.requestId && claim.traceId === context.traceId &&
      claim.body.walletId === context.scope.walletId, "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const response = await providerJson(this.host, session, "/v1/w3s/user/sign/transaction", "POST",
      claim.traceId, JSON.stringify(claim.body));
    const challengeId = object(response.data)?.challengeId;
    assert(uuid(challengeId), "BULL_CIRCLE_CHALLENGE_CREATE_UNCERTAIN", 503);
    // Retain the authenticated response even if caller authority expired during I/O.
    this.journal.recordProviderChallenge(parsed.orderId, parsed.step, claim.requestId, claim.traceId, challengeId);
    return publicResult(this.journal.status(subject, parsed.orderId, parsed.step));
  }

  /** Explicit presentation is separate from creation and never creates another
   * challenge. Recheck authenticated provider wallet and current journal scope
   * immediately before returning the exact original challenge ID. */
  async presentation(subject: Subject, orderId: string, step: BullBuyerStep) {
    const parsed = parseOrderStep(orderId, step);
    const original = this.journal.status(subject, parsed.orderId, parsed.step);
    assert(original.state === "awaiting_result" && original.challengeId, "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    this.journal.authorizePresentation(subject, parsed.orderId, parsed.step, original.challengeId);
    const context = this.journal.providerContext(subject, parsed.orderId, parsed.step);
    const session = this.credentials(subject, context.scope);
    assert(hash(context) === hash(this.journal.providerContext(subject, parsed.orderId, parsed.step)),
      "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    const wallet = await providerJson(this.host, session, "/v1/w3s/wallets/" + context.scope.walletId, "GET", crypto.randomUUID());
    requireWallet(wallet, context.scope);
    assert(hash(context) === hash(this.journal.providerContext(subject, parsed.orderId, parsed.step)),
      "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED", 409);
    return this.journal.authorizePresentation(subject, parsed.orderId, parsed.step, original.challengeId);
  }
}
