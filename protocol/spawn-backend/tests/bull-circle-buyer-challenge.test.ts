import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { BullFundedOrderStore, type BullFundedTerms } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal } from "../src/external-work/bull-base-buyer-wallet";
import { CircleBuyerChallengeJournal, type CircleBuyerScope } from "../src/external-work/bull-circle-buyer-challenge";
import { terms, quote } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

// Deliberately unreachable nonces; no provider API or broadcast transport.
const gas = { nonce: 9007199254740000, gas_limit: "400000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" };
const payer = new Wallet("0x" + "42".repeat(32));
const wrongPayer = new Wallet("0x" + "63".repeat(32));
const challengeId = "c4d1da72-111e-4d52-bdbf-2e74a2d803d5";
const otherChallenge = "c4d1da72-111e-4d52-bdbf-2e74a2d803d6";
const authority = { allows: () => true };
function approvals(t: BullFundedTerms) {
  const approval = (role: "buyer" | "seller") => ({
    role, owner_id: role + "-owner", installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t), wallet: role === "buyer" ? t.payer : t.payee, receipt_id: role + "-signature",
  });
  return { buyer: approval("buyer"), seller: approval("seller") };
}

describe("Circle original buyer challenge provenance", () => {
  let directory: string, sql: TestSql, buyer: BullBaseBuyerWalletJournal,
    challenges: CircleBuyerChallengeJournal<string>, orders: BullFundedOrderStore, now: number,
    active: boolean, scope: CircleBuyerScope;
  const id = terms.order_id;
  const subject = "authenticated-buyer";
  const rpc = async (method: string) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_call") return "0x" + BigInt(terms.amount_micro).toString(16).padStart(64, "0");
    throw Error("unexpected RPC: " + method);
  };
  function open() {
    sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(directory, "wallet.sqlite"));
    orders = new BullFundedOrderStore(sql, cb => sql.transaction(cb), () => now);
    buyer = new BullBaseBuyerWalletJournal(sql, cb => sql.transaction(cb), orders, () => now);
    challenges = new CircleBuyerChallengeJournal(sql, cb => sql.transaction(cb), buyer, {
      resolve: (s, req) => active && s === subject && req.sender === scope.walletAddress ? scope : null,
    }, () => now);
  }
  function restart() { sql.db.close(); open(); }
  beforeEach(() => {
    now = (quote.expires_at_seconds - 300) * 1000;
    active = true;
    scope = { ownerId: "buyer-owner", installationId: terms.buyer_installation, hostId: "host",
      epoch: 7, mandateId: "grant-1", providerUserId: "circle-user", walletId: "c4d1da72-111e-4d52-bdbf-2e74a2d803d4",
      walletAddress: terms.payer, accountType: "EOA", blockchain: "EVM" };
    directory = mkdtempSync(join(tmpdir(), "bull-circle-challenge-"));
    open(); orders.reserve(terms, approvals(terms));
  });
  afterEach(() => { sql.db.close(); rmSync(directory, { recursive: true, force: true }); });
  const prepare = (step: "approve" | "fund" = "approve") =>
    buyer.prepare(id, step, { ...gas, nonce: gas.nonce + (step === "fund" ? 1 : 0) }, quote, "2000", authority);
  function start(step: "approve" | "fund" = "approve", challenge = challengeId) {
    const req = prepare(step);
    const reservation = challenges.reserve(subject, id, step);
    const claimed = challenges.claimCreate(subject, id, step)!;
    challenges.recordProviderChallenge(id, step, claimed.requestId, claimed.traceId, challenge);
    return { req, reservation, claimed };
  }

  it("retains one trace, original Circle challenge and exact signature across restarts without broadcasting", async () => {
    const req = prepare();
    const reservation = challenges.reserve(subject, id, "approve");
    restart();
    expect(challenges.reserve(subject, id, "approve")).toEqual(reservation);
    const claimed = challenges.claimCreate(subject, id, "approve")!;
    expect(claimed).toEqual({ requestId: req.request_id, traceId: reservation.traceId,
      body: { walletId: scope.walletId, rawTransaction: req.unsigned_transaction } });
    restart();
    expect(challenges.claimCreate(subject, id, "approve")).toBeNull();
    expect(challenges.status(subject, id, "approve").state).toBe("awaiting_provider");
    challenges.recordProviderChallenge(id, "approve", claimed.requestId, claimed.traceId, challengeId);
    restart();
    expect(challenges.status(subject, id, "approve").state).toBe("awaiting_result");
    expect(challenges.authorizePresentation(subject, id, "approve", challengeId))
      .toEqual({ requestId: req.request_id, challengeId });
    const signed = await payer.signTransaction(Transaction.from(req.unsigned_transaction));
    const result = challenges.retainResult(subject, id, "approve", challengeId, signed);
    expect(result.state).toBe("retained");
    expect(() => challenges.authorizePresentation(subject, id, "approve", challengeId))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    expect(JSON.stringify(result)).not.toContain(signed);
    expect(buyer.read(id, "approve")?.transaction_hash).toBeNull();
    restart();
    expect(challenges.retainResult(subject, id, "approve", challengeId, signed)).toEqual(result);
    const noRpc = vi.fn();
    const expected = { transactionHash: Transaction.from(signed).hash, source: "challenge_bound_wallet_signature" };
    await expect(challenges.accept(subject, id, "approve", noRpc)).resolves.toEqual(expected);
    restart();
    await expect(challenges.accept(subject, id, "approve", noRpc)).resolves.toEqual(expected);
    expect(noRpc).not.toHaveBeenCalled();
  });

  it("holds a lost provider reply and denies a second challenge or use of an unclaimed ID", async () => {
    prepare();
    const reservation = challenges.reserve(subject, id, "approve");
    expect(() => challenges.recordProviderChallenge(id, "approve", reservation.requestId, reservation.traceId, challengeId))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    challenges.claimCreate(subject, id, "approve");
    restart();
    expect(challenges.claimCreate(subject, id, "approve")).toBeNull();
    const noRpc = vi.fn();
    await expect(challenges.accept(subject, id, "approve", noRpc)).rejects.toThrow("BULL_CIRCLE_ORIGINAL_SIGNATURE_PENDING");
    expect(() => challenges.recordProviderChallenge(id, "approve", reservation.requestId, otherChallenge, challengeId))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    challenges.recordProviderChallenge(id, "approve", reservation.requestId, reservation.traceId, challengeId);
    expect(() => challenges.recordProviderChallenge(id, "approve", reservation.requestId, reservation.traceId, otherChallenge))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    expect(noRpc).not.toHaveBeenCalled();
  });

  it("denies another owner, epoch, grant, wallet or provider session and cross-request challenge replay", async () => {
    const { req } = start();
    const signed = await payer.signTransaction(Transaction.from(req.unsigned_transaction));
    expect(() => challenges.retainResult("other-owner", id, "approve", challengeId, signed))
      .toThrow("BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED");
    const original = scope;
    for (const changed of [{ ownerId: "other" }, { installationId: "other" }, { hostId: "other" },
      { epoch: 8 }, { mandateId: "grant-2" }, { providerUserId: "other-user" }, { walletId: otherChallenge }]) {
      scope = { ...original, ...changed };
      expect(() => challenges.retainResult(subject, id, "approve", challengeId, signed))
        .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    }
    scope = original;
    prepare("fund");
    challenges.reserve(subject, id, "fund");
    const claim = challenges.claimCreate(subject, id, "fund")!;
    expect(() => challenges.recordProviderChallenge(id, "fund", claim.requestId, claim.traceId, challengeId))
      .toThrow("BULL_CIRCLE_CHALLENGE_REUSED");
    expect(challenges.status(subject, id, "fund").state).toBe("awaiting_provider");
  });

  it("rejects wrong challenge, signer, changed unsigned bytes and expired or revoked authority", async () => {
    const { req } = start();
    const tx = Transaction.from(req.unsigned_transaction);
    const signed = await payer.signTransaction(tx);
    expect(() => challenges.retainResult(subject, id, "approve", otherChallenge, signed))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    const altered = await payer.signTransaction({ ...tx.toJSON(), nonce: tx.nonce + 1 });
    const wrong = await wrongPayer.signTransaction(tx);
    for (const raw of ["0x02ff", signed + "00", altered, wrong]) {
      expect(() => challenges.retainResult(subject, id, "approve", challengeId, raw))
        .toThrow("BULL_CIRCLE_CHALLENGE_SIGNATURE_MISMATCH");
    }
    expect(challenges.status(subject, id, "approve").transactionHash).toBeNull();
    active = false;
    expect(() => challenges.retainResult(subject, id, "approve", challengeId, signed))
      .toThrow("BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED");
    active = true; now = quote.expires_at_seconds * 1000;
    expect(() => challenges.retainResult(subject, id, "approve", challengeId, signed))
      .toThrow("BULL_CIRCLE_CHALLENGE_EXPIRED");
    expect(buyer.read(id, "approve")?.transaction_hash).toBeNull();
  });

  it("rechecks the current grant after the funding allowance lookup and retains the original only", async () => {
    const { req } = start("fund");
    const signed = await payer.signTransaction(Transaction.from(req.unsigned_transaction));
    challenges.retainResult(subject, id, "fund", challengeId, signed);
    await expect(challenges.accept(subject, id, "fund", async method => {
      if (method === "eth_call") active = false;
      return rpc(method);
    })).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(orders.read(id)?.funding_tx).toBeNull();
    restart(); active = true;
    expect(challenges.status(subject, id, "fund").transactionHash).toBe(Transaction.from(signed).hash);
    await expect(challenges.accept(subject, id, "fund", rpc)).resolves.toMatchObject({ transactionHash: Transaction.from(signed).hash });
    expect(orders.read(id)?.funding_tx).toBe(Transaction.from(signed).hash);
  });

  it.each(["reserve", "claim", "present"] as const)("denies stale %s after original funding is confirmed", async phase => {
    prepare();
    if (phase !== "reserve") challenges.reserve(subject, id, "approve");
    if (phase === "present") {
      const claimed = challenges.claimCreate(subject, id, "approve")!;
      challenges.recordProviderChallenge(id, "approve", claimed.requestId, claimed.traceId, challengeId);
    }
    prepare("fund");
    const fundHash = await buyer.sign(id, "fund", {
      ...authority, signOnly: req => payer.signTransaction(Transaction.from(req.unsigned_transaction)),
    }, rpc);
    const funded = await orders.confirmFunding(id, async () => ({
      agreement_id: "7", transaction_hash: fundHash, block_hash: "0x" + "ab".repeat(32), block_number: 10,
    }));
    expect(funded.status).toBe("funded");
    restart();
    const execute = phase === "reserve" ? () => challenges.reserve(subject, id, "approve") :
      phase === "claim" ? () => challenges.claimCreate(subject, id, "approve") :
      () => challenges.authorizePresentation(subject, id, "approve", challengeId);
    expect(execute).toThrow("BULL_WALLET_REQUEST_STALE");
    if (phase !== "reserve") expect(challenges.status(subject, id, "approve").state)
      .toBe(phase === "claim" ? "reserved" : "awaiting_result");
    expect(buyer.read(id, "approve")?.transaction_hash).toBeNull();
  });


  it.each(["expiry", "revocation", "funded"] as const)("retains the exact delayed provider receipt after %s without new signing authority", async change => {
    const req = prepare();
    challenges.reserve(subject, id, "approve");
    const claim = challenges.claimCreate(subject, id, "approve")!;
    if (change === "expiry") now = quote.expires_at_seconds * 1000;
    else if (change === "revocation") active = false;
    else {
      prepare("fund");
      const fundHash = await buyer.sign(id, "fund", {
        ...authority, signOnly: request => payer.signTransaction(Transaction.from(request.unsigned_transaction)),
      }, rpc);
      await orders.confirmFunding(id, async () => ({
        agreement_id: "7", transaction_hash: fundHash, block_hash: "0x" + "ab".repeat(32), block_number: 10,
      }));
    }
    restart();
    expect(() => challenges.recordProviderChallenge("other-order", "approve", claim.requestId, claim.traceId, challengeId))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    expect(() => challenges.recordProviderChallenge(id, "fund", claim.requestId, claim.traceId, challengeId))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    expect(() => challenges.recordProviderChallenge(id, "approve", hash("different request"), claim.traceId, challengeId))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    expect(() => challenges.recordProviderChallenge(id, "approve", claim.requestId, otherChallenge, challengeId))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    const retained = challenges.recordProviderChallenge(id, "approve", claim.requestId, claim.traceId, challengeId);
    expect(retained).toMatchObject({requestId:req.request_id, challengeId, state:"awaiting_result", transactionHash:null});
    restart();
    expect(challenges.recordProviderChallenge(id, "approve", claim.requestId, claim.traceId, challengeId)).toEqual(retained);
    expect(() => challenges.recordProviderChallenge(id, "approve", claim.requestId, claim.traceId, otherChallenge))
      .toThrow("BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED");
    expect(() => challenges.authorizePresentation(subject, id, "approve", challengeId))
      .toThrow(change === "expiry" ? "BULL_CIRCLE_CHALLENGE_EXPIRED" : change === "revocation" ?
        "BULL_CIRCLE_CHALLENGE_AUTHORITY_REQUIRED" : "BULL_WALLET_REQUEST_STALE");
    expect(buyer.read(id,"approve")?.transaction_hash).toBeNull();
  });

  it("denies corrupt pins after restart and does not create a challenge for an already signed original", async () => {
    prepare();
    await buyer.sign(id, "approve", { ...authority, signOnly: req => payer.signTransaction(Transaction.from(req.unsigned_transaction)) }, rpc);
    expect(() => challenges.reserve(subject, id, "approve")).toThrow("BULL_CIRCLE_ALREADY_SIGNED");
    const { req } = start("fund");
    sql.db.prepare("UPDATE bull_circle_buyer_challenges_v1 SET pin_digest=? WHERE request_id=?").run("broken", req.request_id);
    restart();
    expect(() => challenges.status(subject, id, "fund")).toThrow(expect.objectContaining({ code: "BULL_CIRCLE_CHALLENGE_CORRUPT", status: 500 }));
    const noRpc = vi.fn();
    await expect(challenges.accept(subject, id, "fund", noRpc)).rejects.toThrow("BULL_CIRCLE_CHALLENGE_CORRUPT");
    expect(noRpc).not.toHaveBeenCalled();
  });
});
