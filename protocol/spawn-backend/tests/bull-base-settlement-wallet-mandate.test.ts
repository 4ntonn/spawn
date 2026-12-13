import { Transaction } from "ethers/transaction";
import { Wallet } from "ethers/wallet";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError, hash } from "../src/common";
import { BullFundedOrderStore, type BullFundedTerms, type BullOrder } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal, type BullBaseBuyerMandate } from "../src/external-work/bull-base-buyer-wallet";
import {
  BullBaseSettlementWalletJournal,
  type BullBaseSettlementMandate,
} from "../src/external-work/bull-base-settlement-wallet";
import { quote, terms } from "./bull-base-signed-fixtures";
import { TestSql } from "./sql";

const payer = new Wallet("0x" + "42".repeat(32));
const gas = {
  nonce: 9007199254740000,
  gas_limit: "400000",
  max_fee_per_gas_wei: "1",
  max_priority_fee_per_gas_wei: "0",
};
const terminalGas = { ...gas, nonce: gas.nonce + 2, gas_limit: "100000" };
const id = terms.order_id;

function approvals(t: BullFundedTerms): BullOrder["approvals"] {
  const item = (role: "buyer" | "seller") => ({
    role,
    owner_id: role + "-owner",
    installation_id: role === "buyer" ? t.buyer_installation : t.seller_installation,
    order_digest: hash(t),
    wallet: role === "buyer" ? t.payer : t.payee,
    receipt_id: role + "-signature",
  });
  return { buyer: item("buyer"), seller: item("seller") };
}

describe("BullBaseSettlementWalletJournal strict boolean mandate enforcement", () => {
  let sql: TestSql;
  let now: number;
  let orders: BullFundedOrderStore;
  let buyer: BullBaseBuyerWalletJournal;
  let journal: BullBaseSettlementWalletJournal;

  const buyerMandate: BullBaseBuyerMandate = {
    allows: () => true,
    signOnly: async (r) => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async () => {
      throw Error("fixture cannot broadcast");
    },
  };
  const buyerRpc = async (method: string) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_call") return "0x" + BigInt(terms.amount_micro).toString(16).padStart(64, "0");
    throw Error("unexpected RPC");
  };
  const seen = new Set<string>();
  const rpc = async (method: string, args: readonly unknown[]) => {
    if (method === "eth_chainId") return "0x2105";
    if (method === "eth_getTransactionByHash") return seen.has(String(args[0])) ? { hash: args[0] } : null;
    if (method === "eth_call") return "0x";
    throw Error("unexpected RPC");
  };
  const okMandate: BullBaseSettlementMandate = {
    allows: () => true,
    signOnly: async (r) => payer.signTransaction(Transaction.from(r.unsigned_transaction)),
    submitWithinFeeBound: async (_r, raw) => {
      const h = Transaction.from(raw).hash!;
      seen.add(h);
      return h;
    },
  };

  async function fund() {
    buyer.prepare(id, "approve", gas, quote, "2000", buyerMandate);
    await buyer.sign(id, "approve", buyerMandate, buyerRpc);
    buyer.prepare(id, "fund", { ...gas, nonce: gas.nonce + 1 }, quote, "3000", buyerMandate);
    const funding = await buyer.sign(id, "fund", buyerMandate, buyerRpc);
    await orders.confirmFunding(id, async () => ({
      transaction_hash: funding,
      block_hash: "0x" + "b".repeat(64),
      block_number: 20,
      agreement_id: "21",
    }));
    now = (terms.expires_at_seconds + 1) * 1000;
  }

  beforeEach(() => {
    sql = new TestSql();
    now = (quote.expires_at_seconds - 300) * 1000;
    const tx = <T>(fn: () => T) => sql.transaction(fn);
    orders = new BullFundedOrderStore(sql, tx, () => now);
    buyer = new BullBaseBuyerWalletJournal(sql, tx, orders, () => now);
    journal = new BullBaseSettlementWalletJournal(sql, tx, () => now);
    seen.clear();
    orders.reserve(terms, approvals(terms));
  });

  afterEach(() => {
    sql.db.close();
  });

  it("rejects async Promise<false> and truthy non-boolean mandate.allows results on prepare, sign, acceptSignature, and submit", async () => {
    await fund();
    const badAllows = [
      () => Promise.resolve(false),
      () => "false",
      () => 1,
      () => ({}),
    ];
    for (const allows of badAllows) {
      const badMandate = {
        ...okMandate,
        allows: allows as unknown as BullBaseSettlementMandate["allows"],
      };
      expect(() => journal.prepare(id, "refund", terminalGas, "7000", badMandate)).toThrow(DomainError);
      expect(() => journal.prepare(id, "refund", terminalGas, "7000", badMandate)).toThrow(
        /^BULL_WALLET_MANDATE_REQUIRED$/,
      );
      expect(journal.read(id)).toBeNull();
    }

    const req = journal.prepare(id, "refund", terminalGas, "7000", okMandate);
    const rawSigned = await okMandate.signOnly(req);

    for (const allows of badAllows) {
      const signOnly = vi.fn(okMandate.signOnly);
      const badMandate = {
        ...okMandate,
        allows: allows as unknown as BullBaseSettlementMandate["allows"],
        signOnly,
      };
      await expect(journal.sign(id, badMandate)).rejects.toThrow(/^BULL_WALLET_MANDATE_REQUIRED$/);
      expect(signOnly).not.toHaveBeenCalled();
      expect(() => journal.acceptSignature(id, rawSigned, badMandate)).toThrow(
        /^BULL_WALLET_MANDATE_REQUIRED$/,
      );
    }

    const txHash = journal.acceptSignature(id, rawSigned, okMandate);
    expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);

    for (const allows of badAllows) {
      const submitWithinFeeBound = vi.fn(okMandate.submitWithinFeeBound);
      const badMandate = {
        ...okMandate,
        allows: allows as unknown as BullBaseSettlementMandate["allows"],
        submitWithinFeeBound,
      };
      await expect(journal.submit(id, badMandate, rpc)).rejects.toThrow(
        /^BULL_WALLET_MANDATE_REQUIRED$/,
      );
      expect(submitWithinFeeBound).not.toHaveBeenCalled();
    }
    expect(seen.size).toBe(0);
  });

  it("rejects missing or malformed mandate objects as DomainError BULL_WALLET_MANDATE_REQUIRED instead of TypeError", async () => {
    await fund();
    for (const bad of [null, undefined, {}]) {
      try {
        journal.prepare(id, "refund", terminalGas, "7000", bad as unknown as BullBaseSettlementMandate);
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(DomainError);
        expect((err as DomainError).code).toBe("BULL_WALLET_MANDATE_REQUIRED");
      }
    }
  });

  it("rejects an allows-only mandate on sign and submit as DomainError BULL_WALLET_MANDATE_REQUIRED instead of TypeError", async () => {
    await fund();
    // Exactly the shape signOnlyAuthority() returns: allows only, no
    // signOnly/submitWithinFeeBound implementation.
    const allowsOnly = { allows: () => true } as unknown as BullBaseSettlementMandate;
    const req = journal.prepare(id, "refund", terminalGas, "7000", okMandate);
    const rawSigned = await okMandate.signOnly(req);
    expect(rawSigned).toMatch(/^0x02[0-9a-f]+$/);
    try {
      await journal.sign(id, allowsOnly);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("BULL_WALLET_MANDATE_REQUIRED");
    }
    const txHash = journal.acceptSignature(id, rawSigned, okMandate);
    expect(txHash).toMatch(/^0x[0-9a-f]{64}$/);
    try {
      await journal.submit(id, allowsOnly, rpc);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(DomainError);
      expect((err as DomainError).code).toBe("BULL_WALLET_MANDATE_REQUIRED");
    }
    expect(seen.size).toBe(0);
  });

  it("allows an explicit synchronous boolean true mandate through prepare, sign, and submit", async () => {
    await fund();
    journal.prepare(id, "refund", terminalGas, "7000", okMandate);
    const txHash = await journal.sign(id, okMandate);
    expect(await journal.submit(id, okMandate, rpc)).toBe(txHash);
    expect(seen.has(txHash)).toBe(true);
  });

  it("snapshots gas own data properties once in prepare and rejects getter TOCTOU, null/undefined, extra keys, and hidden/symbol keys", async () => {
    await fund();

    // Mutating gas.nonce getter: on unpatched code, prepareBaseBullSettlementRequest reads
    // gas.nonce to build the unsigned tx while BullBaseSettlementWalletJournal.prepare re-reads
    // gas.nonce for requireUnusedBullWalletNonce and SQL INSERT, corrupting the persisted row.
    let reads = 0;
    const toctouGas = {
      gas_limit: terminalGas.gas_limit,
      max_fee_per_gas_wei: terminalGas.max_fee_per_gas_wei,
      max_priority_fee_per_gas_wei: terminalGas.max_priority_fee_per_gas_wei,
      get nonce() {
        reads++;
        return reads <= 4 ? terminalGas.nonce : terminalGas.nonce + 1;
      },
    };
    expect(() => journal.prepare(id, "refund", toctouGas, "7000", okMandate)).toThrow(DomainError);
    expect(() => journal.prepare(id, "refund", toctouGas, "7000", okMandate)).toThrow(
      /^BULL_SETTLEMENT_SIGNING_MISMATCH$/,
    );
    expect(reads).toBe(0);
    expect(journal.read(id)).toBeNull();

    // Throwing getter must be rejected without invoking it.
    let threw = false;
    const throwingGas = {
      gas_limit: terminalGas.gas_limit,
      max_fee_per_gas_wei: terminalGas.max_fee_per_gas_wei,
      max_priority_fee_per_gas_wei: terminalGas.max_priority_fee_per_gas_wei,
      get nonce(): number {
        threw = true;
        throw new Error("getter exploded");
      },
    };
    expect(() => journal.prepare(id, "refund", throwingGas, "7000", okMandate)).toThrow(
      /^BULL_SETTLEMENT_SIGNING_MISMATCH$/,
    );
    expect(threw).toBe(false);

    // Null/undefined, arrays, extra keys, non-enumerable keys, and symbol keys must fail closed.
    const extraGas = { ...terminalGas, extra: 1 };
    const hiddenGas = { ...terminalGas };
    Object.defineProperty(hiddenGas, "hidden", { value: 1, enumerable: false });
    const symGas = { ...terminalGas, [Symbol("s")]: 1 };

    for (const badGas of [null, undefined, [], extraGas, hiddenGas, symGas]) {
      expect(() =>
        journal.prepare(id, "refund", badGas as unknown as typeof terminalGas, "7000", okMandate),
      ).toThrow(/^BULL_SETTLEMENT_SIGNING_MISMATCH$/);
      expect(journal.read(id)).toBeNull();
    }

    // Valid plain gas control succeeds cleanly.
    const req = journal.prepare(id, "refund", { ...terminalGas }, "7000", okMandate);
    expect(journal.read(id)?.request.request_id).toBe(req.request_id);
  });

  it("maps throwing mandate.allows, revoked Proxy mandates, and throwing/invalid clocks to typed DomainError", async () => {
    await fund();

    const throwingAllows = {
      ...okMandate,
      allows: () => {
        throw new Error("mandate store offline");
      },
    };
    expect(() => journal.prepare(id, "refund", terminalGas, "7000", throwingAllows)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_MANDATE_REQUIRED", status: 409 }),
    );

    const revoked = Proxy.revocable(okMandate, {});
    revoked.revoke();
    expect(() => journal.prepare(id, "refund", terminalGas, "7000", revoked.proxy)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_MANDATE_REQUIRED", status: 409 }),
    );

    const badClock = new BullBaseSettlementWalletJournal(sql, (fn) => sql.transaction(fn), () => Number.NaN);
    expect(() => badClock.prepare(id, "refund", terminalGas, "7000", okMandate)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_CLOCK_INVALID", status: 500 }),
    );

    const throwingClock = new BullBaseSettlementWalletJournal(sql, (fn) => sql.transaction(fn), () => {
      throw new Error("clock unavailable");
    });
    expect(() => throwingClock.prepare(id, "refund", terminalGas, "7000", okMandate)).toThrow(
      expect.objectContaining({ code: "BULL_WALLET_CLOCK_INVALID", status: 500 }),
    );
  });
});
