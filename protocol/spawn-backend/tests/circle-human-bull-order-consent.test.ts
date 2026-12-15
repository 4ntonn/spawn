import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Wallet } from "ethers/wallet";
import { verifyMessage } from "ethers/hash";
import { hexlify, toUtf8Bytes } from "ethers/utils";
import { hash } from "../src/common";
import { CircleHumanWalletProvisioning, type CircleHumanProfile, type CircleHumanWalletHost } from "../src/external-work/circle-human-wallet";
import { CircleHumanBullOrderConsent, type CircleBullNativeApprovalHost, type CircleBullNativeChallenge, type CircleBullQuotedApprovalInput } from "../src/external-work/circle-human-bull-order-consent";
import { terms, quote } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const payer = new Wallet("0x" + "42".repeat(32));
const seller = new Wallet("0x" + "43".repeat(32));
const walletId = "c4d1da72-111e-4d52-bdbf-2e74a2d803d5";
const setId = "c4d1da72-111e-4d52-bdbf-2e74a2d803d6";
const initialization = "c4d1da72-111e-4d52-bdbf-2e74a2d803d7";
const signing = "c4d1da72-111e-4d52-bdbf-2e74a2d803d8";
const secrets = { apiKey: "fixture-api-key", userToken: "fixture-user-token", encryptionKey: "fixture-encryption-key" };
const disposals: (() => void)[] = [];
afterEach(() => { for (const dispose of disposals.splice(0)) dispose(); });

async function fixture(role: "buyer" | "seller" = "buyer", profile: CircleHumanProfile = "EVM") {
  const directory = mkdtempSync(join(tmpdir(), "circle-order-consent-"));
  const filename = join(directory, "wallet.sqlite");
  const connections: TestSql[] = [];
  let sql: TestSql, wallets: CircleHumanWalletProvisioning<string>, flow: CircleHumanBullOrderConsent<string>;
  let userId: string | undefined, refId: string | undefined, initialized = false;
  let active = true, nativeActive = true, sessionRef = "original-session";
  let now = (quote.expires_at_seconds - 300) * 1000;
  let afterCall: ((path: string) => Promise<void> | void) | undefined;
  let afterNativeChallenge: (() => void) | undefined;
  let loseSignReply = false, loseApproveReply = false, loseLookupReply = false;
  let approvals = 0, lookups = 0, challenges = 0;
  let receipt: Record<string, unknown> | null = null;
  const nativeTerms = { ...terms, payee: seller.address.toLowerCase(), fee_quote: { ...quote } };
  const owner = role === "buyer" ? "buyer-owner" : "seller-owner";
  const wallet = role === "buyer" ? payer : seller;
  const input: CircleBullQuotedApprovalInput = {
    role, installation_id: role === "buyer" ? terms.buyer_installation : terms.seller_installation,
    order: { conversation_id: terms.conversation_id, quote_id: hash(nativeTerms) },
  };
  const preview: CircleBullNativeChallenge = {
    ownerId: owner, projectId: "project-1", epoch: 7,
    approval: {
      order_id: terms.order_id, order_digest: hash(nativeTerms), role,
      message: `SPAWN Bull service order approval v1\nOrigin: https://native.example.invalid\nRole: ${role}\nOwner: ${owner}\nProject: project-1\nInstallation: ${input.installation_id}\nGrant epoch: 7\nOrder: ${terms.order_id}\nNetwork: Base (8453)\nUSDC principal (millionths): 4000000\nPayer: ${nativeTerms.payer}\nPayee: ${nativeTerms.payee}\nArbiter: ${nativeTerms.arbiter}\nContract: ${nativeTerms.contract}\nUSDC token: ${nativeTerms.token}\nBull protocol fee (wei): ${quote.fee_wei}\nBull fee quote expires (Unix seconds): ${quote.expires_at_seconds}\nMaximum protocol fee (wei): ${terms.max_protocol_fee_wei}\nMaximum gas cost (wei): ${terms.max_gas_cost_wei}\nExpires at (Unix seconds): ${terms.expires_at_seconds}\nService revision: ${terms.service_revision}\nOrder digest: ${hash(nativeTerms)}`,
      terms: nativeTerms, deliverable: "A fixture report", acceptance_criteria: ["Exact cited report"],
    },
  };
  const original = structuredClone(preview);
  const calls: { path: string; method: string; body: unknown }[] = [];
  const host: CircleHumanWalletHost<string> = {
    resolve: subject => active && ["session", "new-device"].includes(subject) ? {
      ownerId: owner, projectId: "project-1", providerAccountRef: "provider-app", sessionRef, setupApproved: true,
    } : null,
    apiKey: () => secrets.apiKey,
    fetch: async (url, init) => {
      const path = url.replace("https://api.circle.com", "");
      const body = init.body ? JSON.parse(String(init.body)) : null;
      calls.push({ path, method: init.method!, body });
      expect(init.redirect).toBe("manual");
      expect(init.cache).toBe("no-store");
      expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + secrets.apiKey);
      const response = () => {
        if (path === "/v1/w3s/users") { userId = body.userId; return Response.json({ data: { id: userId, status: "ENABLED" } }); }
        if (path.startsWith("/v1/w3s/users/") && init.method === "GET")
          return userId ? Response.json({ data: { user: { id: userId, status: "ENABLED", pinStatus: initialized ? "ENABLED" : "UNSET" } } }) : new Response(null, { status: 404 });
        if (path === "/v1/w3s/users/token") return Response.json({ data: { userToken: secrets.userToken, encryptionKey: secrets.encryptionKey } });
        if (path === "/v1/w3s/user/initialize") { refId = body.metadata[0].refId; return Response.json({ data: { challengeId: initialization } }); }
        const record = { id: walletId, walletSetId: setId, userId, refId, address: wallet.address, blockchain: profile, accountType: "EOA", custodyType: "ENDUSER", state: "LIVE" };
        if (path.startsWith("/v1/w3s/wallets?")) return Response.json({ data: { wallets: initialized ? [record] : [] } });
        if (path === "/v1/w3s/wallets/" + walletId) return Response.json({ data: { wallet: record } });
        if (path === "/v1/w3s/user/sign/message") {
          expect(body).toEqual({ walletId, message: original.approval.message, encodedByHex: false });
          expect(new Headers(init.headers).get("X-User-Token")).toBe(secrets.userToken);
          if (loseSignReply) throw Error("lost provider reply " + secrets.apiKey);
          return Response.json({ data: { challengeId: signing } });
        }
        if (path === "/v1/w3s/user/challenges/" + signing)
          return Response.json({ data: { challenge: { id: signing, type: "SIGN_MESSAGE", status: "PENDING" } } });
        throw Error("unexpected fixture request " + path);
      };
      const result = response();
      await afterCall?.(path);
      return result;
    },
  };
  const native: CircleBullNativeApprovalHost<string> = {
    challenge: async (subject, candidate) => {
      challenges++;
      if (!nativeActive || !["session", "new-device"].includes(subject) ||
        hash(candidate) !== hash(input) || now >= quote.expires_at_seconds * 1000) throw Error("native challenge denied");
      const result = structuredClone(preview);
      afterNativeChallenge?.();
      return result;
    },
    approve: async (subject, candidate) => {
      if (!nativeActive || !["session", "new-device"].includes(subject)) throw Error("native owner denied");
      const { signature, ...locator } = candidate;
      expect(locator).toEqual(input);
      expect(verifyMessage(original.approval.message, signature).toLowerCase()).toBe(wallet.address.toLowerCase());
      approvals++;
      receipt = { order_id: terms.order_id, order_digest: input.order.quote_id, role,
        receipt_id: "bull_approval_" + hash(original.approval.message).slice(7) };
      if (loseApproveReply) throw Error("native reply lost");
      return receipt as Awaited<ReturnType<CircleBullNativeApprovalHost<string>["approve"]>>;
    },
    lookupOriginalReceipt: async (subject, retained) => {
      lookups++;
      if (!nativeActive || !["session", "new-device"].includes(subject) || retained.ownerId !== owner || retained.projectId !== "project-1") throw Error("native owner denied");
      expect(retained.input).toEqual(input);
      expect(retained.approval.message).toBe(original.approval.message);
      if (loseLookupReply) throw Error("native lookup unavailable");
      return receipt as Awaited<ReturnType<CircleBullNativeApprovalHost<string>["approve"]>> | null;
    },
  };
  function open() {
    sql = new TestSql(); sql.db.close(); sql.db = new DatabaseSync(filename); connections.push(sql);
    wallets = new CircleHumanWalletProvisioning(sql, fn => sql.transaction(fn), host, profile);
    flow = new CircleHumanBullOrderConsent(sql, fn => sql.transaction(fn), wallets, native, () => now);
  }
  open();
  disposals.push(() => { for (const connection of connections) { try { connection.db.close(); } catch {} } rmSync(directory, { recursive: true, force: true }); });
  await wallets!.start("session"); initialized = true; await wallets!.reconcile("session"); calls.length = 0;
  return {
    input, preview, original, host, native, wallet, calls,
    get flow() { return flow!; }, get sql() { return sql!; },
    get approvals() { return approvals; }, get lookups() { return lookups; }, get challenges() { return challenges; },
    signPosts: () => calls.filter(call => call.path === "/v1/w3s/user/sign/message"),
    restart() { sql!.db.close(); open(); },
    second() { const prior = flow!; open(); return prior; },
    activate(value: boolean) { active = value; nativeActive = value; },
    newSession() { sessionRef = "new-session"; },
    expire() { now = quote.expires_at_seconds * 1000; },
    setNow(value: number) { now = value; },
    get wallets() { return wallets!; },
    afterCall(fn: typeof afterCall) { afterCall = fn; },
    afterNativeChallenge(fn: typeof afterNativeChallenge) { afterNativeChallenge = fn; },
    loseSignReply() { loseSignReply = true; }, loseApproveReply() { loseApproveReply = true; },
    loseLookupReply() { loseLookupReply = true; },
    receipt(value: Record<string, unknown> | null) { receipt = value; },
    async sdk(message = original.approval.message) { return { type: "SIGN_MESSAGE", status: "COMPLETE", data: { signature: await wallet.signMessage(message) } }; },
  };
}

describe("Circle original native Bull order consent", () => {
  it("preserves one native message and reaches the native verifier across a file-backed restart and clean session", async () => {
    const f = await fixture();
    expect(await f.flow.create("session", f.input)).toMatchObject({ state: "awaiting_user" });
    f.restart(); f.newSession();
    expect(await f.flow.create("new-device", f.input)).toMatchObject({ state: "awaiting_user" });
    expect(f.signPosts()).toHaveLength(1);
    const presentation = await f.flow.presentation("new-device", f.input);
    expect(presentation).toMatchObject({ challengeId: signing, userToken: secrets.userToken, encryptionKey: secrets.encryptionKey, cacheControl: "no-store" });
    expect(presentation).not.toHaveProperty("apiKey");
    const sdk = await f.sdk();
    expect(await f.flow.retainResult("new-device", f.input, signing, sdk)).toMatchObject({ state: "signature_retained" });
    f.restart();
    const approved = await f.flow.apply("new-device", f.input);
    expect(approved).toMatchObject({ state: "approved", receipt: { receipt_id: "bull_approval_" + hash(f.original.approval.message).slice(7) } });
    expect(f.approvals).toBe(1);
    expect(await f.flow.apply("new-device", f.input)).toEqual(approved);
    expect(f.approvals).toBe(1);
    expect(JSON.stringify(approved)).not.toContain(sdk.data.signature);
    const journal = JSON.stringify(f.sql.db.prepare("SELECT * FROM bull_circle_order_consents_v1").all());
    for (const secret of Object.values(secrets)) expect(journal).not.toContain(secret);
    expect(f.sql.db.prepare("SELECT name FROM sqlite_master WHERE name IN ('bull_funded_orders','native_bull_owner_approvals')").all()).toHaveLength(0);
  });
  it("binds seller consent to the payee without creating a buyer transaction", async () => {
    const f = await fixture("seller");
    await f.flow.create("session", f.input);
    await f.flow.retainResult("session", f.input, signing, await f.sdk());
    expect(await f.flow.apply("session", f.input)).toMatchObject({ state: "approved", receipt: { role: "seller" } });
  });
  it.each(["payee-is-payer", "payee-is-payer-checksummed", "arbiter-is-payer", "payee-is-token", "zero-amount", "hex-amount", "non-numeric-amount", "seller-is-buyer"])(
    "refuses consent terms with %s before a message request", async change => {
      const f = await fixture();
      const t = f.preview.approval.terms;
      if (change === "payee-is-payer") t.payee = t.payer;
      if (change === "payee-is-payer-checksummed") t.payee = "0x" + t.payer.slice(2).toUpperCase();
      if (change === "arbiter-is-payer") t.arbiter = t.payer;
      if (change === "payee-is-token") t.payee = t.token;
      if (change === "zero-amount") t.amount_micro = "0";
      if (change === "hex-amount") t.amount_micro = "0x10";
      if (change === "non-numeric-amount") t.amount_micro = "four";
      if (change === "seller-is-buyer") t.seller_installation = t.buyer_installation;
      f.preview.approval.order_digest = hash(t);
      f.input.order.quote_id = hash(t);
      await expect(f.flow.create("session", f.input)).rejects.toMatchObject({
        code: "BULL_CIRCLE_ORDER_CONSENT_NATIVE_BINDING_MISMATCH",
        status: 409,
      });
      expect(f.signPosts()).toHaveLength(0);
    });
  it("claims exactly one provider POST across concurrent connections and preserves the original trace", async () => {
    const f = await fixture(); const other = f.second();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    f.afterCall(async path => { if (path === "/v1/w3s/user/sign/message") await gate; });
    const first = f.flow.create("session", f.input);
    for (let i = 0; i < 100 && !f.signPosts().length; i++) await new Promise(resolve => setTimeout(resolve, 1));
    try {
      expect(f.signPosts()).toHaveLength(1);
      expect(await other.create("session", f.input)).toMatchObject({ state: "awaiting_provider" });
    } finally { release(); }
    await first;
    expect(f.signPosts()).toHaveLength(1);
  });
  it("holds an ambiguous provider POST across restart without creating or presenting a replacement", async () => {
    const f = await fixture(); f.loseSignReply();
    await expect(f.flow.create("session", f.input)).rejects.toThrow("BULL_CIRCLE_ORDER_CONSENT_PROVIDER_OUTCOME_UNKNOWN");
    f.restart();
    expect(await f.flow.create("session", f.input)).toMatchObject({ state: "awaiting_provider" });
    await expect(f.flow.presentation("session", f.input)).rejects.toThrow();
    expect(f.signPosts()).toHaveLength(1);
  });
  it.each(["revoked", "expired"])("retains a late authentic provider ID when current consent is %s", async change => {
    const f = await fixture();
    f.afterCall(path => { if (path === "/v1/w3s/user/sign/message") change === "revoked" ? f.activate(false) : f.expire(); });
    await expect(f.flow.create("session", f.input)).rejects.toThrow();
    expect(f.sql.db.prepare("SELECT state,challenge_id FROM bull_circle_order_consents_v1").get()).toEqual({ state: "awaiting_user", challenge_id: signing });
    await expect(f.flow.presentation("session", f.input)).rejects.toThrow();
    expect(f.signPosts()).toHaveLength(1);
  });
  it.each(["owner", "project", "role", "wallet", "quote", "installation"])("rejects mismatched native %s before a message request", async field => {
    const f = await fixture();
    if (field === "owner") f.preview.ownerId = "other-owner";
    if (field === "project") f.preview.projectId = "other-project";
    if (field === "role") f.preview.approval.role = "seller";
    if (field === "wallet") f.preview.approval.terms.payer = seller.address.toLowerCase();
    if (field === "quote") f.preview.approval.order_digest = hash("another quote");
    if (field === "installation") f.preview.approval.terms.buyer_installation = "other-installation";
    await expect(f.flow.create("session", f.input)).rejects.toThrow();
    expect(f.signPosts()).toHaveLength(0);
  });
  it.each(["message", "epoch", "terms"])("does not replace an original after its native %s changes", async field => {
    const f = await fixture(); await f.flow.create("session", f.input);
    if (field === "message") f.preview.approval.message += "\nChanged consent";
    if (field === "epoch") f.preview.epoch++;
    if (field === "terms") f.preview.approval.terms.amount_micro = "1";
    await expect(f.flow.create("session", f.input)).rejects.toThrow();
    await expect(f.flow.presentation("session", f.input)).rejects.toThrow();
    expect(f.signPosts()).toHaveLength(1);
  });
  it("rechecks native eligibility after provider inventory and after the SDK presentation read", async () => {
    const f = await fixture();
    f.afterCall(path => { if (path === "/v1/w3s/wallets/" + walletId) f.preview.epoch++; });
    await expect(f.flow.create("session", f.input)).rejects.toThrow();
    expect(f.signPosts()).toHaveLength(0);
    f.preview.epoch = 7; f.afterCall(undefined); await f.flow.create("session", f.input);
    f.afterCall(path => { if (path === "/v1/w3s/user/challenges/" + signing) f.preview.approval.message += "changed"; });
    await expect(f.flow.presentation("session", f.input)).rejects.toThrow();
  });
  it("denies disclosure after session revocation during an asynchronous native read", async () => {
    const f = await fixture(); await f.flow.create("session", f.input);
    f.afterNativeChallenge(() => f.activate(false));
    await expect(f.flow.presentation("session", f.input)).rejects.toThrow();
  });
  it("withholds a presentation consumed by another connection during its final native check", async () => {
    const f = await fixture(); await f.flow.create("session", f.input);
    const other = f.second();
    let release!: () => void;
    let waiting!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const blocked = new Promise<void>(resolve => { waiting = resolve; });
    const originalChallenge = f.native.challenge;
    let calls = 0;
    f.native.challenge = async (subject, input) => {
      const result = await originalChallenge(subject, input);
      // Initial preview, post-enrollment check, post-provider check, final check.
      if (++calls === 4) { waiting(); await gate; }
      return result;
    };
    const presenting = f.flow.presentation("session", f.input);
    await blocked;
    try {
      await other.retainResult("session", f.input, signing, await f.sdk());
      f.loseApproveReply();
      await expect(other.apply("session", f.input)).rejects.toThrow("BULL_CIRCLE_ORDER_CONSENT_NATIVE_OUTCOME_UNKNOWN");
      expect((await f.flow.status("session", f.input))?.state).toBe("native_outcome_unknown");
    } finally { release(); }
    await expect(presenting).rejects.toThrow("BULL_CIRCLE_ORDER_CONSENT_ORIGINAL_REQUIRED");
    f.restart();
    expect((await f.flow.status("session", f.input))?.state).toBe("native_outcome_unknown");
    expect(await f.flow.create("session", f.input)).toMatchObject({ state: "native_outcome_unknown" });
    expect(await f.flow.apply("session", f.input)).toMatchObject({ state: "native_outcome_unknown" });
    expect(f.approvals).toBe(1);
    expect(f.signPosts()).toHaveLength(1);
  });
  it.each([
    null,
    { type: "SIGN_TRANSACTION", status: "COMPLETE", data: { signature: "ignored" } },
    { type: "SIGN_MESSAGE", status: "FAILED", data: { signature: "ignored" } },
    { type: "SIGN_MESSAGE", status: "COMPLETED", data: { signature: "ignored" } },
    { type: "SIGN_MESSAGE", status: "COMPLETE", data: { signedTransaction: "ignored" } },
  ])("requires the documented complete message SDK envelope (%#)", async result => {
    const f = await fixture(); await f.flow.create("session", f.input);
    await expect(f.flow.retainResult("session", f.input, signing, result)).rejects.toThrow();
    expect((await f.flow.status("session", f.input))?.state).toBe("awaiting_user");
    expect(f.approvals).toBe(0);
  });
  it("rejects a callback error, wrong challenge, wrong signer and hex-encoded substitute message", async () => {
    const f = await fixture(); await f.flow.create("session", f.input);
    const sdk = await f.sdk();
    await expect(f.flow.retainResult("session", f.input, signing, { ...sdk, error: { code: 155701 } })).rejects.toThrow();
    await expect(f.flow.retainResult("session", f.input, initialization, sdk)).rejects.toThrow();
    await expect(f.flow.retainResult("session", f.input, signing, { ...sdk, data: { signature: await seller.signMessage(f.original.approval.message) } })).rejects.toThrow();
    await expect(f.flow.retainResult("session", f.input, signing, await f.sdk(hexlify(toUtf8Bytes(f.original.approval.message))))).rejects.toThrow();
    await expect(f.flow.retainResult("session", f.input, signing, sdk)).resolves.toMatchObject({ state: "signature_retained" });
  });
  it("preserves unknown native apply after a lost reply and never repeats approve", async () => {
    const f = await fixture(); await f.flow.create("session", f.input);
    await f.flow.retainResult("session", f.input, signing, await f.sdk()); f.loseApproveReply();
    await expect(f.flow.apply("session", f.input)).rejects.toThrow("BULL_CIRCLE_ORDER_CONSENT_NATIVE_OUTCOME_UNKNOWN");
    f.restart();
    expect(await f.flow.apply("session", f.input)).toMatchObject({ state: "native_outcome_unknown" });
    f.expire();
    expect(await f.flow.status("session", f.input)).toMatchObject({ state: "native_outcome_unknown" });
    expect(f.approvals).toBe(1); expect(f.signPosts()).toHaveLength(1);
  });
  it("reconciles only the original committed native receipt after expiry without another approval", async () => {
    const f = await fixture(); await f.flow.create("session", f.input);
    await f.flow.retainResult("session", f.input, signing, await f.sdk()); f.loseApproveReply();
    await expect(f.flow.apply("session", f.input)).rejects.toThrow();
    f.restart(); f.expire(); const before = f.challenges;
    expect(await f.flow.reconcile("session", f.input)).toMatchObject({ state: "approved" });
    expect(f.challenges).toBe(before); expect(f.approvals).toBe(1); expect(f.lookups).toBe(1);
  });
  it.each(["missing", "unavailable", "absent-port"])("keeps native apply unknown when receipt recovery is %s", async mode => {
    const f = await fixture(); await f.flow.create("session", f.input);
    await f.flow.retainResult("session", f.input, signing, await f.sdk()); f.loseApproveReply();
    await expect(f.flow.apply("session", f.input)).rejects.toThrow();
    if (mode === "missing") f.receipt(null);
    if (mode === "unavailable") f.loseLookupReply();
    if (mode === "absent-port") delete f.native.lookupOriginalReceipt;
    f.expire(); expect(await f.flow.reconcile("session", f.input)).toMatchObject({ state: "native_outcome_unknown" });
    expect(f.approvals).toBe(1);
  });
  it("rejects a substituted native receipt and never invents approval from the SDK signature", async () => {
    const f = await fixture(); await f.flow.create("session", f.input);
    await f.flow.retainResult("session", f.input, signing, await f.sdk()); f.loseApproveReply();
    await expect(f.flow.apply("session", f.input)).rejects.toThrow();
    for (const changed of [{ order_id: "other" }, { order_digest: hash("other") }, { role: "seller" }, { receipt_id: "invented" }]) {
      f.receipt({ order_id: terms.order_id, order_digest: f.input.order.quote_id, role: "buyer", receipt_id: "bull_approval_" + hash(f.original.approval.message).slice(7), ...changed });
      await expect(f.flow.reconcile("session", f.input)).rejects.toThrow();
      expect((await f.flow.status("session", f.input))?.state).toBe("native_outcome_unknown");
    }
  });
  it.each(["state", "message", "signature", "receipt"])("fails closed on corrupt retained %s", async field => {
    const f = await fixture(); await f.flow.create("session", f.input);
    await f.flow.retainResult("session", f.input, signing, await f.sdk());
    if (field === "state") f.sql.db.exec("UPDATE bull_circle_order_consents_v1 SET state='reserved'");
    if (field === "message") f.sql.db.exec("UPDATE bull_circle_order_consents_v1 SET pin=json_set(pin,'$.approval.message','changed')");
    if (field === "signature") f.sql.db.prepare("UPDATE bull_circle_order_consents_v1 SET signature=?").run(await seller.signMessage(f.original.approval.message));
    if (field === "receipt") f.sql.db.exec("UPDATE bull_circle_order_consents_v1 SET receipt='{}'");
    await expect(f.flow.status("session", f.input)).rejects.toThrow("BULL_CIRCLE_ORDER_CONSENT_CORRUPT");
    await expect(f.flow.apply("session", f.input)).rejects.toThrow();
    expect(f.approvals).toBe(0);
  });
  it.each(["message", "deliverable", "acceptance_criteria"] as const)(
    "refuses a blank-rendering %s in a new consent preview before any sign POST",
    async (field) => {
      const f = await fixture();
      if (field === "acceptance_criteria") f.preview.approval.acceptance_criteria = ["Visible", "\u2800"];
      else f.preview.approval[field] = "\u200b\uFFF9";
      await expect(f.flow.create("session", f.input)).rejects.toThrow(
        "BULL_CIRCLE_ORDER_CONSENT_NATIVE_BINDING_MISMATCH",
      );
      expect(f.signPosts()).toHaveLength(0);
    },
  );
  it("does not use a testnet enrollment for native mainnet commercial consent", async () => {
    const f = await fixture("buyer", "EVM-TESTNET");
    await expect(f.flow.create("session", f.input)).rejects.toThrow("CIRCLE_HUMAN_WALLET_MAINNET_REQUIRED");
    expect(f.signPosts()).toHaveLength(0);
  });
  it("maps malformed input and malformed bound enrollment to DomainError instead of raw ZodError", async () => {
    const f = await fixture();
    const badInput = { ...f.input, role: "arbiter" } as unknown as typeof f.input;
    await expect(f.flow.create("session", badInput)).rejects.toMatchObject({
      code: "BULL_CIRCLE_ORDER_CONSENT_ORIGINAL_REQUIRED",
      status: 409,
    });
    await expect(f.flow.status("session", badInput)).rejects.toMatchObject({
      code: "BULL_CIRCLE_ORDER_CONSENT_ORIGINAL_REQUIRED",
      status: 409,
    });
    const badWallets = {
      withVerifiedBoundSession: async (_subject: string, fn: (bound: any) => Promise<unknown>) =>
        fn({
          enrollment: { ownerId: "owner-1", projectId: "project-1", walletAddress: "not-an-address" },
          credentials: { userToken: "tok", encryptionKey: "key" },
          assertCurrent: () => undefined,
          refresh: async () => undefined,
        }),
    } as any;
    const flowWithBadEnrollment = new CircleHumanBullOrderConsent(
      f.sql,
      fn => f.sql.transaction(fn),
      badWallets,
      f.native,
      () => 1_000,
    );
    await expect(flowWithBadEnrollment.create("session", f.input)).rejects.toMatchObject({
      code: "BULL_CIRCLE_ORDER_CONSENT_NATIVE_BINDING_MISMATCH",
      status: 409,
    });
    await expect(flowWithBadEnrollment.status("session", f.input)).rejects.toMatchObject({
      code: "BULL_CIRCLE_ORDER_CONSENT_NATIVE_BINDING_MISMATCH",
      status: 409,
    });
  });
  it("fails closed on non-positive, non-integer, or throwing clocks in unexpired check", async () => {
    const f = await fixture();
    for (const badNow of [0, -1, Number.NEGATIVE_INFINITY, Number.NaN, 1.5]) {
      f.setNow(badNow);
      await expect(f.flow.create("session", f.input)).rejects.toMatchObject({
        code: "BULL_CIRCLE_ORDER_CONSENT_EXPIRED",
        status: 409,
      });
    }
    const throwingFlow = new CircleHumanBullOrderConsent(
      f.sql,
      fn => f.sql.transaction(fn),
      f.wallets,
      f.native,
      () => { throw new Error("clock unavailable"); },
    );
    await expect(throwingFlow.create("session", f.input)).rejects.toMatchObject({
      code: "BULL_CIRCLE_ORDER_CONSENT_EXPIRED",
      status: 409,
    });
    expect(f.signPosts()).toHaveLength(0);
  });
});
