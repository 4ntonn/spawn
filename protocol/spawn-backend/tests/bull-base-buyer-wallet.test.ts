import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
} from "../src/external-work/bull-funded-order";
import {
  prepareBaseBullOrderQuote,
  acceptBaseBullOrderQuote,
} from "../src/external-work/bull-base-order-quote";
import {
  BullBaseBuyerWalletJournal,
  type BullBaseBuyerMandate,
} from "../src/external-work/bull-base-buyer-wallet";
import {
  BULL_BASE_FEE_SIGNER,
  prepareBaseBullBuyerTransaction,
  verifyBaseBullFundingEnvelope,
} from "../src/external-work/bull-base-signed";
import { qualifyCircleBullBaseBuyerSignature, type CircleBullBuyerConnection } from "../src/external-work/bull-circle-base-buyer";
import { historical, terms, quote, quoted } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

// The deliberately unreachable nonce and one-wei gas cap keep the test wallet offline.
const gas = {
  nonce: 9007199254740000,
  gas_limit: "400000",
  max_fee_per_gas_wei: "1",
  max_priority_fee_per_gas_wei: "0",
};
const testPayer = new Wallet("0x" + "42".repeat(32));
const historicalTerms = {
  ...terms,
  payer: "0xb0daa3eda4cf12ce25ed0588f5fcf3311c50ca36",
  payee: "0x9e636dd86e8d7357de8e2f4617ae53cab53f52b7",
  arbiter: "0xfd21472616693b0808e42152f6f243be07f73c05",
  expires_at_seconds: 1796414000,
  terms_hash:
    "0xfc164ddab68f62d0f85132865058830253f9f9a77c42173ce6c8735bb9748e4c",
};
function ownerApprovals(t: BullFundedTerms) {
  const approval = (role: "buyer" | "seller") => ({
    role,
    owner_id: role + "-owner",
    installation_id:
      role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t),
    wallet: role === "buyer" ? t.payer : t.payee,
    receipt_id: role + "-signature",
  });
  return { buyer: approval("buyer"), seller: approval("seller") };
}
it("recovers the payer, original transaction and real Bull fee signature from a historical 4-USDC lock", () => {
  expect(
    verifyBaseBullFundingEnvelope(
      historicalTerms,
      historical.raw,
      BULL_BASE_FEE_SIGNER,
      historical.timestamp,
    ),
  ).toEqual({
    transaction_hash: historical.hash,
    sender: historicalTerms.payer,
    nonce: 1,
    gas_cost_wei: "6000000000000",
    protocol_fee_wei: "29621335655646",
    quote_expiry_seconds: 1796158400,
  });
  for (const mismatch of [
    { payer: terms.payer },
    { payee: terms.payee },
    { arbiter: terms.arbiter },
    { amount_micro: "3999999" },
    { terms_hash: terms.terms_hash },
    { expires_at_seconds: 1796413999 },
    { max_gas_cost_wei: "5999999999999" },
    { max_protocol_fee_wei: "29621335655645" },
    { contract: terms.payer },
    { token: terms.payee },
  ]) {
    expect(() =>
      verifyBaseBullFundingEnvelope(
        { ...historicalTerms, ...mismatch },
        historical.raw,
        BULL_BASE_FEE_SIGNER,
        historical.timestamp,
      ),
    ).toThrow();
  }
  expect(() =>
    verifyBaseBullFundingEnvelope(
      historicalTerms,
      historical.raw,
      terms.payer,
      historical.timestamp,
    ),
  ).toThrow();
  expect(() =>
    verifyBaseBullFundingEnvelope(
      historicalTerms,
      historical.raw,
      BULL_BASE_FEE_SIGNER,
      1796158400,
    ),
  ).toThrow();
});
it("rejects signed repricing, substituted payable calls, appended calldata, and noncanonical typed envelopes", async () => {
  const now = quote.expires_at_seconds - 5;
  const unsigned = prepareBaseBullBuyerTransaction(
    terms,
    "fund",
    gas,
    quote,
    BULL_BASE_FEE_SIGNER,
    now,
  );
  const tx = Transaction.from(unsigned);
  const good = await testPayer.signTransaction(tx);
  expect(
    verifyBaseBullFundingEnvelope(terms, good, BULL_BASE_FEE_SIGNER, now)
      .transaction_hash,
  ).toBe(Transaction.from(good).hash);
  const wrongSender = new Wallet("0x" + "63".repeat(32));
  const raw = [
    good + "00",
    await wrongSender.signTransaction(tx),
    await testPayer.signTransaction({ ...tx.toJSON(), chainId: 1 }),
    await testPayer.signTransaction({ ...tx.toJSON(), to: terms.arbiter }),
    await testPayer.signTransaction({ ...tx.toJSON(), value: tx.value + 1n }),
    await testPayer.signTransaction({ ...tx.toJSON(), data: tx.data + "00" }),
    await testPayer.signTransaction({
      ...tx.toJSON(),
      accessList: [{ address: terms.token, storageKeys: [] }],
    }),
    await testPayer.signTransaction({
      ...tx.toJSON(),
      maxFeePerGas: BigInt(terms.max_gas_cost_wei),
    }),
  ];
  for (const changed of raw)
    expect(() =>
      verifyBaseBullFundingEnvelope(terms, changed, BULL_BASE_FEE_SIGNER, now),
    ).toThrow();
  const wrongCall = await testPayer.signTransaction({ ...tx.toJSON(), data: "0xdeadbeef" });
  const mismatch = expect.objectContaining({ code: "BULL_BASE_SIGNING_MISMATCH", status: 409 });
  for (const malformed of ["0x02ff", wrongCall]) {
    expect(() => verifyBaseBullFundingEnvelope(terms, malformed, BULL_BASE_FEE_SIGNER, now))
      .toThrow(mismatch);
  }
  expect(() => prepareBaseBullBuyerTransaction(
    terms, "approve", gas, { ...quote, signature: "0x" + "11".repeat(64) + "00" }, BULL_BASE_FEE_SIGNER, now,
  )).toThrow(mismatch);
  expect(() =>
    prepareBaseBullBuyerTransaction(
      terms,
      "approve",
      gas,
      { ...quote, fee_wei: "0" },
      BULL_BASE_FEE_SIGNER,
      now,
    ),
  ).toThrow();
});
it("constructs the pre-approval request and validates the provider-selected expiry without predicting a clock", () => {
  const conversation: Parameters<typeof prepareBaseBullOrderQuote>[0] =
    JSON.parse(JSON.stringify(quoted.conv));
  const now = quoted.response.expiresAt - 3600;
  const wrongCall = {
    ...quoted.response,
    steps: quoted.response.steps.map((step, index) => index === 1
      ? { ...step, transaction: { ...step.transaction, data: "0xdeadbeef" } }
      : step),
  };
  expect(() => acceptBaseBullOrderQuote(conversation, quoted.input, wrongCall, now))
    .toThrow(expect.objectContaining({ code: "BULL_BASE_SIGNING_MISMATCH", status: 409 }));
  expect(prepareBaseBullOrderQuote(conversation, quoted.input).terms).toBe(
    quoted.request_commitment,
  );
  const complete = acceptBaseBullOrderQuote(
    conversation,
    quoted.input,
    quoted.response,
    now,
  );
  expect(complete.expires_at_seconds).toBe(quoted.response.expiresAt);
  expect(complete.terms_hash).toBe(quoted.response.termsHash);
  expect(complete.fee_quote.expires_at_seconds).toBe(
    quoted.response.quoteExpiresAt,
  );
  expect(
    prepareBaseBullBuyerTransaction(
      complete,
      "fund",
      gas,
      complete.fee_quote,
      BULL_BASE_FEE_SIGNER,
      now,
    ),
  ).toMatch(/^0x02/);
  const sql = new TestSql(),
    orders = new BullFundedOrderStore(
      sql,
      (fn) => sql.transaction(fn),
      () => now * 1000,
    );
  try {
    expect(
      orders.reserve(complete, ownerApprovals(complete)).order_digest,
    ).toBe(hash(complete));
    const changed = {
      ...complete,
      expires_at_seconds: complete.expires_at_seconds + 1,
    };
    expect(() => orders.reserve(changed, ownerApprovals(complete))).toThrow(
      "BULL_FUNDED_TERMS_MISMATCH",
    );
    const tests = [
      { ...quoted.response, expiresAt: quoted.response.expiresAt + 1 },
      {
        ...quoted.response,
        quoteExpiresAt: quoted.response.quoteExpiresAt + 1,
      },
      { ...quoted.response, steps: [...quoted.response.steps].reverse() },
      {
        ...quoted.response,
        steps: quoted.response.steps.map((s, i) => ({
          ...s,
          transaction: {
            ...s.transaction,
            data: s.transaction.data + (i === 1 ? "00" : ""),
          },
        })),
      },
    ];
    for (const q of tests)
      expect(() =>
        acceptBaseBullOrderQuote(conversation, quoted.input, q, now),
      ).toThrow();
    expect(() =>
      acceptBaseBullOrderQuote(
        conversation,
        { ...quoted.input, service_revision: hash("different") },
        quoted.response,
        now,
      ),
    ).toThrow();
  } finally {
    sql.db.close();
  }
});

describe("Base buyer mandate and original wallet requests", () => {
  let directory: string,
    sql: TestSql,
    orders: BullFundedOrderStore,
    journal: BullBaseBuyerWalletJournal,
    now: number;
  let allowance = 0n;
  const observed = new Set<string>();
  const rpc = async (method: string, args: readonly unknown[]) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getTransactionByHash")
      return observed.has(args[0] as string) ? { hash: args[0] } : null;
    if (method === "eth_call") {
      const { data } = args[0] as { data: string };
      return (
        "0x" +
        (data.startsWith("0xdd62ed3e") ? allowance : 1n)
          .toString(16)
          .padStart(64, "0")
      );
    }
    throw Error("unexpected RPC: " + method);
  };
  const mandate: BullBaseBuyerMandate = {
    allows: () => true,
    signOnly: async (req) =>
      testPayer.signTransaction(Transaction.from(req.unsigned_transaction)),
    submitWithinFeeBound: async (_req, raw) => Transaction.from(raw).hash!,
  };
  function open() {
    sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(directory, "wallet.sqlite"));
    orders = new BullFundedOrderStore(
      sql,
      (cb) => sql.transaction(cb),
      () => now,
    );
    journal = new BullBaseBuyerWalletJournal(
      sql,
      (cb) => sql.transaction(cb),
      orders,
      () => now,
    );
  }
  beforeEach(() => {
    now = (quote.expires_at_seconds - 300) * 1000;
    directory = mkdtempSync(join(tmpdir(), "bull-signed-"));
    open();
    orders.reserve(terms, ownerApprovals(terms));
    allowance = 0n;
    observed.clear();
  });
  afterEach(() => {
    sql.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const id = terms.order_id;

  type CircleUserWallet = Extract<CircleBullBuyerConnection, { product: "user-controlled" }>;
  const circleWallet = (readOriginal: CircleUserWallet["readOriginal"]): CircleUserWallet => ({
    product: "user-controlled", accountType: "EOA", blockchain: "EVM",
    address: testPayer.address, readOriginal,
  });

  it("journals one exact user-approved Circle funding envelope and recovers the hash without broadcasting", async () => {
    allowance = BigInt(terms.amount_micro);
    const authority = { allows: mandate.allows };
    const original = journal.prepare(id, "fund", gas, quote, "2000", authority);
    const signed = await testPayer.signTransaction(Transaction.from(original.unsigned_transaction));
    const readOriginal = vi.fn<CircleUserWallet["readOriginal"]>(async requestId => ({
      requestId, signedTransaction: signed,
    }));
    const connection = circleWallet(readOriginal);
    const digest = Transaction.from(signed).hash;
    await expect(qualifyCircleBullBaseBuyerSignature(journal, id, "fund", connection, authority, rpc))
      .resolves.toEqual({ transactionHash: digest, source: "verified_circle_result" });
    expect(readOriginal).toHaveBeenCalledWith(original.request_id, {
      blockchain: "EVM", walletAddress: terms.payer, rawTransaction: original.unsigned_transaction,
    });
    expect(orders.read(id)?.funding_tx).toBe(digest);
    sql.db.close();
    open();
    await expect(qualifyCircleBullBaseBuyerSignature(journal, id, "fund", connection, authority, rpc))
      .resolves.toEqual({ transactionHash: digest, source: "existing_journal" });
    expect(readOriginal).toHaveBeenCalledTimes(1);
    expect(observed.size).toBe(0);
  });

  it("rechecks the caller's current grant when a concurrent signer journals the original during allowance lookup", async () => {
    allowance = BigInt(terms.amount_micro);
    const request = journal.prepare(id, "fund", gas, quote, "0", mandate);
    const signed = await testPayer.signTransaction(Transaction.from(request.unsigned_transaction));
    let active = true;
    const lookup = vi.fn<CircleUserWallet["readOriginal"]>();
    const concurrent: typeof rpc = async (method, args) => {
      if (method === "eth_call" && active) {
        await journal.acceptSignature(id, "fund", signed, mandate, rpc);
        active = false;
      }
      return rpc(method, args);
    };
    await expect(qualifyCircleBullBaseBuyerSignature(journal, id, "fund", circleWallet(lookup),
      { allows: () => active }, concurrent)).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(lookup).not.toHaveBeenCalled();
    await expect(qualifyCircleBullBaseBuyerSignature(journal, id, "fund", circleWallet(lookup), mandate, rpc))
      .resolves.toEqual({ transactionHash: Transaction.from(signed).hash, source: "existing_journal" });
    expect(lookup).not.toHaveBeenCalled();
  });

  it("holds the Circle CLI, smart accounts, wrong payer and unaffordable requests before a challenge", async () => {
    const readOriginal = vi.fn<CircleUserWallet["readOriginal"]>();
    const wallet = circleWallet(readOriginal);
    const authority = { allows: mandate.allows };
    const sign = (connection: CircleBullBuyerConnection) =>
      qualifyCircleBullBaseBuyerSignature(journal, id, "approve", connection, authority, rpc);
    expect(() => journal.prepare(id, "approve", gas, quote, terms.max_gas_cost_wei, authority))
      .toThrow("BULL_AGGREGATE_GAS_LIMIT");
    journal.prepare(id, "approve", gas, quote, "0", authority);
    await expect(sign({ product: "agent-cli" })).rejects.toThrow("BULL_CIRCLE_RAW_SIGNING_UNAVAILABLE");
    await expect(sign({ ...wallet, accountType: "SCA" })).rejects.toThrow("BULL_CIRCLE_EVM_EOA_REQUIRED");
    await expect(sign({ ...wallet, blockchain: "SOL" })).rejects.toThrow("BULL_CIRCLE_EVM_EOA_REQUIRED");
    await expect(sign({ ...wallet, address: terms.payee })).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(readOriginal).not.toHaveBeenCalled();
    expect(journal.read(id, "approve")?.transaction_hash).toBeNull();
  });

  it("rejects a substituted Circle result, changed transaction and revoked approval", async () => {
    let active = true;
    const authority = { allows: () => active };
    const original = journal.prepare(id, "approve", gas, quote, "0", authority);
    const tx = Transaction.from(original.unsigned_transaction);
    const signed = await testPayer.signTransaction(tx);
    const changed = await testPayer.signTransaction({ ...tx.toJSON(), nonce: tx.nonce + 1 });
    const sign = (readOriginal: CircleUserWallet["readOriginal"]) =>
      qualifyCircleBullBaseBuyerSignature(journal, id, "approve", circleWallet(readOriginal), authority, rpc);
    await expect(sign(async () => null)).rejects.toThrow("BULL_CIRCLE_ORIGINAL_SIGNATURE_PENDING");
    await expect(sign(async () => ({ requestId: "other", signedTransaction: signed })))
      .rejects.toThrow("BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    await expect(sign(async requestId => ({ requestId, signedTransaction: changed })))
      .rejects.toThrow("BULL_BASE_SIGNING_MISMATCH");
    await expect(sign(async requestId => {
      active = false;
      return { requestId, signedTransaction: signed };
    })).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(journal.read(id, "approve")?.transaction_hash).toBeNull();
  });
  it("seals requests and the original funding hash before effects, recovers lost signing and broadcast replies", async () => {
    const pending = journal.prepare(id, "approve", gas, quote, "2000", mandate);
    const fund = journal.prepare(
      id,
      "fund",
      { ...gas, nonce: gas.nonce + 1 },
      quote,
      "2000",
      mandate,
    );
    expect(journal.read(id, "approve")).toEqual({
      request: pending,
      transaction_hash: null,
    });
    await expect(journal.sign(id, "fund", mandate, rpc)).rejects.toThrow(
      "BULL_ALLOWANCE_MISMATCH",
    );
    expect(orders.read(id)?.funding_tx).toBeNull();
    const keys: string[] = [];
    const lostSign = {
      ...mandate,
      signOnly: async (req: typeof pending) => {
        keys.push(req.request_id);
        await mandate.signOnly(req);
        throw Error("wallet reply lost");
      },
    };
    await expect(journal.sign(id, "approve", lostSign, rpc)).rejects.toThrow(
      "wallet reply lost",
    );
    sql.db.close();
    open();
    expect(journal.read(id, "approve")?.request.request_id).toBe(keys[0]);
    const approval = await journal.sign(id, "approve", mandate, rpc);
    const loseReply = {
      ...mandate,
      submitWithinFeeBound: async (req: typeof pending, raw: string) => {
        const h = Transaction.from(raw).hash!;
        expect(journal.read(id, req.step)?.transaction_hash).toBe(h);
        if (req.step === "fund") expect(orders.read(id)?.funding_tx).toBe(h);
        observed.add(h);
        allowance = req.step === "approve" ? BigInt(terms.amount_micro) : 0n;
        throw Error("RPC reply lost");
      },
    };
    await expect(journal.submit(id, "approve", loseReply, rpc)).rejects.toThrow(
      "RPC reply lost",
    );
    expect(await journal.submit(id, "approve", loseReply, rpc)).toBe(approval);
    const funding = await journal.sign(id, "fund", mandate, rpc);
    expect(fund.request_id).not.toBe(pending.request_id);
    expect(orders.read(id)?.funding_tx).toBe(funding);
    await expect(journal.submit(id, "fund", loseReply, rpc)).rejects.toThrow(
      "RPC reply lost",
    );
    sql.db.close();
    open();
    now = (quote.expires_at_seconds + 1) * 1000;
    expect(await journal.submit(id, "fund", loseReply, rpc)).toBe(funding);
    expect(journal.read(id, "fund")?.transaction_hash).toBe(funding);
    expect(observed.size).toBe(2);
  });
  it("refuses nonce inversion, cumulative Base fee overruns, altered approval bytes and revoked authority before dispatch", async () => {
    journal.prepare(id, "approve", gas, quote, "2000000000000000", mandate);
    expect(() =>
      journal.prepare(
        id,
        "fund",
        { ...gas, nonce: gas.nonce - 1 },
        quote,
        "0",
        mandate,
      ),
    ).toThrow("BULL_WALLET_NONCE_ORDER");
    expect(() =>
      journal.prepare(
        id,
        "fund",
        { ...gas, nonce: gas.nonce + 1 },
        quote,
        "1000000000000000",
        mandate,
      ),
    ).toThrow("BULL_AGGREGATE_GAS_LIMIT");
    expect(() =>
      journal.prepare(
        id,
        "approve",
        { ...gas, nonce: gas.nonce + 2 },
        quote,
        "0",
        mandate,
      ),
    ).toThrow("BULL_ORIGINAL_WALLET_REQUEST_REQUIRED");
    const original = journal.read(id, "approve")!.request;
    const tx = Transaction.from(original.unsigned_transaction);
    tx.data = tx.data.slice(0, -64) + "f".repeat(64);
    const bad = await testPayer.signTransaction(tx);
    await expect(
      journal.acceptSignature(id, "approve", bad, mandate, rpc),
    ).rejects.toThrow("BULL_BASE_SIGNING_MISMATCH");
    expect(journal.read(id, "approve")?.transaction_hash).toBeNull();
    await journal.sign(id, "approve", mandate, rpc);
    let allowed = true;
    const submit = vi.fn(mandate.submitWithinFeeBound);
    const constrained = {
      ...mandate,
      allows: () => allowed,
      submitWithinFeeBound: submit,
    };
    await expect(
      journal.submit(id, "approve", constrained, async (method, args) => {
        if (method === "eth_call") allowed = false;
        return rpc(method, args);
      }),
    ).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(submit).toHaveBeenCalledTimes(0);
  });

  it("rejects an unreadable original before preparing a peer or calling the wallet", async () => {
    journal.prepare(id, "approve", gas, quote, "2000", mandate);
    sql.db
      .prepare(
        "UPDATE bull_buyer_wallet_requests SET body=? WHERE order_id=? AND step=?",
      )
      .run("{broken", id, "approve");
    const corrupt = expect.objectContaining({
      code: "BULL_WALLET_REQUEST_CORRUPT",
      status: 500,
    });
    expect(() => journal.read(id, "approve")).toThrow(corrupt);
    expect(() =>
      journal.prepare(id, "approve", gas, quote, "2000", mandate),
    ).toThrow(corrupt);
    expect(() =>
      journal.prepare(
        id,
        "fund",
        { ...gas, nonce: gas.nonce + 1 },
        quote,
        "0",
        mandate,
      ),
    ).toThrow(corrupt);
    expect(journal.read(id, "fund")).toBeNull();

    const wallet = {
      ...mandate,
      signOnly: vi.fn(),
      submitWithinFeeBound: vi.fn(),
    };
    const offlineRpc = vi.fn();
    await expect(
      journal.sign(id, "approve", wallet, offlineRpc),
    ).rejects.toThrow(corrupt);
    await expect(
      journal.submit(id, "approve", wallet, offlineRpc),
    ).rejects.toThrow(corrupt);
    expect(wallet.signOnly).not.toHaveBeenCalled();
    expect(wallet.submitWithinFeeBound).not.toHaveBeenCalled();
    expect(offlineRpc).not.toHaveBeenCalled();
  });
  it("rejects a valid-JSON wrong-shape stored wallet request as BULL_WALLET_REQUEST_CORRUPT", async () => {
    journal.prepare(id, "approve", gas, quote, "2000", mandate);
    const corrupt = expect.objectContaining({
      code: "BULL_WALLET_REQUEST_CORRUPT",
      status: 500,
    });
    for (const body of ["null", '"x"', "42", "true", "[]"]) {
      sql.db
        .prepare(
          "UPDATE bull_buyer_wallet_requests SET body=? WHERE order_id=? AND step=?",
        )
        .run(body, id, "approve");
      expect(() => journal.read(id, "approve")).toThrow(corrupt);
      expect(() =>
        journal.prepare(id, "approve", gas, quote, "2000", mandate),
      ).toThrow(corrupt);
    }
  });


  it("requires a readable stored gas bound before reserving the next step", () => {
    journal.prepare(id, "approve", gas, quote, "2000", mandate);
    sql.db
      .prepare(
        "UPDATE bull_buyer_wallet_requests SET gas_bound=? WHERE order_id=? AND step=?",
      )
      .run("unavailable", id, "approve");
    expect(() =>
      journal.prepare(
        id,
        "fund",
        { ...gas, nonce: gas.nonce + 1 },
        quote,
        "0",
        mandate,
      ),
    ).toThrow(
      expect.objectContaining({
        code: "BULL_WALLET_REQUEST_CORRUPT",
        status: 500,
      }),
    );
    expect(journal.read(id, "fund")).toBeNull();
  });

  it("rejects plausible but corrupted buyer rows before authority, RPC, signing or submission after restart", async () => {
    const request = journal.prepare(id, "approve", gas, quote, "2000", mandate);
    const original = await journal.sign(id, "approve", mandate, rpc);
    const signed = await testPayer.signTransaction(Transaction.from(request.unsigned_transaction));
    const different = await testPayer.signTransaction({
      ...Transaction.from(request.unsigned_transaction).toJSON(), nonce: gas.nonce + 1,
    });
    const validBound = (BigInt(gas.gas_limit) * BigInt(gas.max_fee_per_gas_wei) + 2000n).toString();
    const corrupt = expect.objectContaining({ code: "BULL_WALLET_REQUEST_CORRUPT", status: 500 });
    const { request_id: _requestId, ...requestBody } = request;
    const extraBody = { ...requestBody, signed_bytes: "0xdeadbeef" };
    const cases = [
      [JSON.stringify({ ...extraBody, request_id: hash(extraBody) }), validBound, signed, original, gas.nonce],
      [JSON.stringify({ ...request, additional_fee_bound_wei: "0" }), validBound, signed, original, gas.nonce],
      [JSON.stringify(request), "0", signed, original, gas.nonce],
      [JSON.stringify(request), validBound, different, original, gas.nonce],
      [JSON.stringify(request), validBound, signed, null, gas.nonce],
      [JSON.stringify(request), validBound, signed, original, gas.nonce + 1],
    ] as const;
    for (const values of cases) {
      sql.db.prepare("UPDATE bull_buyer_wallet_requests SET body=?,gas_bound=?,signed=?,tx_hash=?,nonce=? WHERE order_id=? AND step='approve'").run(...values, id);
      sql.db.close();
      open();
      const authority = vi.fn(() => true);
      const wallet = { allows: authority, signOnly: vi.fn(mandate.signOnly), submitWithinFeeBound: vi.fn(mandate.submitWithinFeeBound) };
      const offlineRpc = vi.fn(rpc);
      expect(() => journal.read(id, "approve")).toThrow(corrupt);
      await expect(journal.sign(id, "approve", wallet, offlineRpc)).rejects.toThrow(corrupt);
      await expect(journal.submit(id, "approve", wallet, offlineRpc)).rejects.toThrow(corrupt);
      expect(authority).not.toHaveBeenCalled();
      expect(wallet.signOnly).not.toHaveBeenCalled();
      expect(wallet.submitWithinFeeBound).not.toHaveBeenCalled();
      expect(offlineRpc).not.toHaveBeenCalled();
      // Reopen on the next iteration with a statement tied to the current database.
      sql.db.prepare("UPDATE bull_buyer_wallet_requests SET body=?,gas_bound=?,signed=?,tx_hash=?,nonce=? WHERE order_id=? AND step='approve'")
        .run(JSON.stringify(request), validBound, signed, original, gas.nonce, id);
    }
  });

  it("rechecks the retained fee reservation after the final asynchronous simulation", async () => {
    journal.prepare(id, "approve", gas, quote, "2000", mandate);
    await journal.sign(id, "approve", mandate, rpc);
    const submit = vi.fn(mandate.submitWithinFeeBound);
    const corruptAfterSimulation: typeof rpc = async (method, args) => {
      const result = await rpc(method, args);
      if (method === "eth_call" && !(args[0] as { data: string }).data.startsWith("0xdd62ed3e")) {
        sql.db.prepare("UPDATE bull_buyer_wallet_requests SET gas_bound='0' WHERE order_id=? AND step='approve'").run(id);
      }
      return result;
    };
    await expect(journal.submit(id, "approve", { ...mandate, submitWithinFeeBound: submit }, corruptAfterSimulation))
      .rejects.toThrow(expect.objectContaining({ code: "BULL_WALLET_REQUEST_CORRUPT", status: 500 }));
    expect(submit).not.toHaveBeenCalled();
  });

  it("rejects a mandate without signOnly or submitWithinFeeBound with BULL_WALLET_MANDATE_REQUIRED", async () => {
    journal.prepare(id, "approve", gas, quote, "2000", mandate);
    // An allows-only mandate (the shape signOnlyAuthority() returns) must fail with the typed
    // 409, not an untyped TypeError from the raw call — same class of bug #808 fixed for allows.
    const allowsOnly = { allows: () => true };
    await expect(
      journal.sign(id, "approve", allowsOnly as unknown as BullBaseBuyerMandate, rpc),
    ).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");

    await journal.sign(id, "approve", mandate, rpc);
    const noSubmit = { allows: () => true, signOnly: mandate.signOnly };
    await expect(
      journal.submit(id, "approve", noSubmit as unknown as BullBaseBuyerMandate, rpc),
    ).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
  });

  it("requires an explicit boolean true from mandate.allows across prepare, acceptSignature, sign, and submit", async () => {
    const badAuthorities: unknown[] = [
      null,
      undefined,
      {},
      { allows: "yes" },
      { allows: () => "no" },
      { allows: () => 1 },
      { allows: () => ({}) },
    ];
    for (const bad of badAuthorities) {
      expect(() =>
        journal.prepare(
          id,
          "approve",
          gas,
          quote,
          "2000",
          bad as BullBaseBuyerMandate,
        ),
      ).toThrow("BULL_WALLET_MANDATE_REQUIRED");
    }
    expect(journal.read(id, "approve")).toBeNull();

    const prepared = journal.prepare(id, "approve", gas, quote, "2000", mandate);
    const signed = await testPayer.signTransaction(
      Transaction.from(prepared.unsigned_transaction),
    );
    const truthyMandate = {
      allows: (() => "no") as unknown as () => boolean,
      signOnly: vi.fn(mandate.signOnly),
      submitWithinFeeBound: vi.fn(mandate.submitWithinFeeBound),
    };
    await expect(
      journal.acceptSignature(id, "approve", signed, truthyMandate, rpc),
    ).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    await expect(
      journal.sign(id, "approve", truthyMandate, rpc),
    ).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(truthyMandate.signOnly).not.toHaveBeenCalled();

    await journal.sign(id, "approve", mandate, rpc);
    await expect(
      journal.submit(id, "approve", truthyMandate, rpc),
    ).rejects.toThrow("BULL_WALLET_MANDATE_REQUIRED");
    expect(truthyMandate.submitWithinFeeBound).not.toHaveBeenCalled();
  });

  it("snapshots gas own data properties once in prepare and rejects getter TOCTOU, null/undefined, extra keys, and hidden/symbol keys", () => {
    // Mutating gas.nonce getter: on unpatched code, prepareBaseBullBuyerTransaction reads
    // gas.nonce to build the unsigned tx while BullBaseBuyerWalletJournal.prepare re-reads
    // gas.nonce for requireUnusedBullWalletNonce, peer ordering, and SQL INSERT.
    let nonceReads = 0;
    const toctouNonceGas = {
      gas_limit: gas.gas_limit,
      max_fee_per_gas_wei: gas.max_fee_per_gas_wei,
      max_priority_fee_per_gas_wei: gas.max_priority_fee_per_gas_wei,
      get nonce() {
        nonceReads++;
        return nonceReads <= 2 ? gas.nonce : gas.nonce + 1;
      },
    };
    expect(() =>
      journal.prepare(id, "approve", toctouNonceGas, quote, "2000", mandate),
    ).toThrow("BULL_BASE_SIGNING_MISMATCH");
    expect(nonceReads).toBe(0);
    expect(journal.read(id, "approve")).toBeNull();

    // Mutating gas.gas_limit getter: on unpatched code, re-reading gas_limit when computing
    // `bound` lets a smaller second read slip past BULL_AGGREGATE_GAS_LIMIT / corrupt gas_bound.
    let limitReads = 0;
    const toctouLimitGas = {
      nonce: gas.nonce,
      max_fee_per_gas_wei: gas.max_fee_per_gas_wei,
      max_priority_fee_per_gas_wei: gas.max_priority_fee_per_gas_wei,
      get gas_limit() {
        limitReads++;
        return limitReads === 1 ? gas.gas_limit : "21000";
      },
    };
    expect(() =>
      journal.prepare(id, "approve", toctouLimitGas, quote, "2000", mandate),
    ).toThrow("BULL_BASE_SIGNING_MISMATCH");
    expect(limitReads).toBe(0);
    expect(journal.read(id, "approve")).toBeNull();

    // Throwing getter must be rejected without invoking it.
    let threw = false;
    const throwingGas = {
      gas_limit: gas.gas_limit,
      max_fee_per_gas_wei: gas.max_fee_per_gas_wei,
      max_priority_fee_per_gas_wei: gas.max_priority_fee_per_gas_wei,
      get nonce(): number {
        threw = true;
        throw new Error("getter exploded");
      },
    };
    expect(() =>
      journal.prepare(id, "approve", throwingGas, quote, "2000", mandate),
    ).toThrow("BULL_BASE_SIGNING_MISMATCH");
    expect(threw).toBe(false);

    // Null/undefined, arrays, extra keys, non-enumerable keys, and symbol keys must fail closed.
    const extraGas = { ...gas, extra: 1 };
    const hiddenGas = { ...gas };
    Object.defineProperty(hiddenGas, "hidden", { value: 1, enumerable: false });
    const symGas = { ...gas, [Symbol("s")]: 1 };

    for (const badGas of [null, undefined, [], extraGas, hiddenGas, symGas]) {
      expect(() =>
        journal.prepare(
          id,
          "approve",
          badGas as unknown as typeof gas,
          quote,
          "2000",
          mandate,
        ),
      ).toThrow("BULL_BASE_SIGNING_MISMATCH");
      expect(journal.read(id, "approve")).toBeNull();
    }

    // Valid plain gas control succeeds cleanly.
    const valid = journal.prepare(id, "approve", { ...gas }, quote, "2000", mandate);
    expect(journal.read(id, "approve")?.request.request_id).toBe(valid.request_id);
  });

  it("fails closed with DomainError when mandate callbacks/getters, revoked Proxies, or clocks throw or return invalid values", async () => {
    const mandateErr = expect.objectContaining({
      code: "BULL_WALLET_MANDATE_REQUIRED",
      status: 409,
    });
    const clockErr = expect.objectContaining({
      code: "BULL_WALLET_CLOCK_INVALID",
      status: 500,
    });

    const throwingAllows = {
      ...mandate,
      allows: () => {
        throw new Error("mandate store offline");
      },
    };
    expect(() =>
      journal.prepare(id, "approve", gas, quote, "2000", throwingAllows),
    ).toThrow(mandateErr);
    expect(journal.read(id, "approve")).toBeNull();

    const revoked = Proxy.revocable(mandate, {});
    revoked.revoke();
    expect(() =>
      journal.prepare(id, "approve", gas, quote, "2000", revoked.proxy),
    ).toThrow(mandateErr);

    const prepared = journal.prepare(id, "approve", gas, quote, "2000", mandate);
    const signed = await testPayer.signTransaction(
      Transaction.from(prepared.unsigned_transaction),
    );
    await expect(
      journal.acceptSignature(id, "approve", signed, throwingAllows, rpc),
    ).rejects.toThrow(mandateErr);
    await expect(
      journal.acceptSignature(id, "approve", signed, revoked.proxy, rpc),
    ).rejects.toThrow(mandateErr);

    const throwingSignOnlyGetter = {
      allows: () => true,
      get signOnly(): BullBaseBuyerMandate["signOnly"] {
        throw new Error("signOnly getter boom");
      },
      submitWithinFeeBound: mandate.submitWithinFeeBound,
    };
    await expect(
      journal.sign(id, "approve", throwingSignOnlyGetter, rpc),
    ).rejects.toThrow(mandateErr);

    await journal.sign(id, "approve", mandate, rpc);
    const throwingSubmitGetter = {
      allows: () => true,
      signOnly: mandate.signOnly,
      get submitWithinFeeBound(): BullBaseBuyerMandate["submitWithinFeeBound"] {
        throw new Error("submit getter boom");
      },
    };
    await expect(
      journal.submit(id, "approve", throwingSubmitGetter, rpc),
    ).rejects.toThrow(mandateErr);

    const badClockNan = new BullBaseBuyerWalletJournal(
      sql,
      (fn) => fn(),
      orders,
      () => Number.NaN,
    );
    expect(() =>
      badClockNan.prepare(
        id,
        "fund",
        { ...gas, nonce: gas.nonce + 1 },
        quote,
        "0",
        mandate,
      ),
    ).toThrow(clockErr);
    const preparedFund = journal.prepare(
      id,
      "fund",
      { ...gas, nonce: gas.nonce + 1 },
      quote,
      "0",
      mandate,
    );
    expect(() =>
      badClockNan.requireUnsignedSigningRequest(id, "fund", preparedFund.request_id),
    ).toThrow(clockErr);

    const badClockThrow = new BullBaseBuyerWalletJournal(
      sql,
      (fn) => fn(),
      orders,
      () => {
        throw new Error("clock unavailable");
      },
    );
    expect(() =>
      badClockThrow.prepare(
        id,
        "fund",
        { ...gas, nonce: gas.nonce + 1 },
        quote,
        "0",
        mandate,
      ),
    ).toThrow(clockErr);
  });
});
