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
});
