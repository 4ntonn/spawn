import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DomainError } from "../src/common";
import { BullBaseCreditWalletJournal, type BullBaseCreditMandate } from "../src/external-work/bull-base-credit-wallet";

function openJournal() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec: (query: string, ...params: unknown[]) => {
      const stmt = db.prepare(query);
      if (/^\s*SELECT\b/i.test(query)) return stmt.all(...(params as any[]));
      stmt.run(...(params as any[]));
      return [];
    },
  };
  const tx = <T,>(fn: () => T) => fn();
  return new BullBaseCreditWalletJournal(sql as any, tx);
}

it("rejects non-function suppliedRpc and invalid pool verifier in sign() with typed DomainError (409)", async () => {
  const journal = openJournal();
  const mandate: BullBaseCreditMandate = { allows: () => true, signOnly: async () => "0x02" };

  await expect(
    journal.sign("order-1", mandate, { verifyExclusive: async () => true }, "not-a-function" as never),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_RPC_REQUIRED" && e.status === 409);

  await expect(
    journal.sign("order-1", mandate, {} as never, (async () => null) as any),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CREDIT_POOL_NOT_EXCLUSIVE" && e.status === 409);

  await expect(
    journal.sign("order-1", mandate, null as never, (async () => null) as any),
  ).rejects.toSatisfy((e: unknown) => e instanceof DomainError && e.code === "BULL_CREDIT_POOL_NOT_EXCLUSIVE" && e.status === 409);
});

it("enforces strict boolean true from mandate.allows and rejects null/invalid mandate with BULL_WALLET_MANDATE_REQUIRED", () => {
  const journal = openJournal();
  const checkAllowed = (mandate: unknown) =>
    (journal as unknown as { allowed: (m: unknown, r: Record<string, unknown>) => void }).allowed(mandate, { order_id: "order-1" });

  expect(() => checkAllowed(null)).toThrowError(DomainError);
  expect(() => checkAllowed(undefined)).toThrowError(DomainError);
  expect(() => checkAllowed({})).toThrowError(DomainError);
  expect(() => checkAllowed({ allows: () => "yes" })).toThrowError(DomainError);
  expect(() => checkAllowed({ allows: () => 1 })).toThrowError(DomainError);
  expect(() => checkAllowed({ allows: () => true })).not.toThrow();

  expect(() =>
    checkAllowed({
      allows: () => {
        throw new Error("mandate store offline");
      },
    }),
  ).toThrow(expect.objectContaining({ code: "BULL_WALLET_MANDATE_REQUIRED", status: 409 }));

  const revokedMandate = Proxy.revocable({ allows: () => true }, {});
  revokedMandate.revoke();
  expect(() => checkAllowed(revokedMandate.proxy)).toThrow(
    expect.objectContaining({ code: "BULL_WALLET_MANDATE_REQUIRED", status: 409 }),
  );
});

it("fails closed with BULL_CREDIT_POOL_NOT_EXCLUSIVE when pool verifier is a revoked Proxy", async () => {
  const journal = openJournal();
  const mandate: BullBaseCreditMandate = { allows: () => true, signOnly: async () => "0x02" };
  const revokedPool = Proxy.revocable({ verifyExclusive: async () => true }, {});
  revokedPool.revoke();

  await expect(
    journal.sign("order-1", mandate, revokedPool.proxy, (async () => null) as any),
  ).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_CREDIT_POOL_NOT_EXCLUSIVE" && e.status === 409,
  );
});

it("fails closed with typed DomainError on revoked-Proxy gas in prepare() and non-callable rpc in confirm()", async () => {
  const journal = openJournal();
  const mandate: BullBaseCreditMandate = { allows: () => true, signOnly: async () => "0x02" };
  const revokedGas = Proxy.revocable(
    { nonce: 1, gas_limit: "100000", max_fee_per_gas_wei: "1", max_priority_fee_per_gas_wei: "0" },
    {},
  );
  revokedGas.revoke();

  expect(() => journal.prepare("order-1", revokedGas.proxy, "0", mandate)).toThrow(
    expect.objectContaining({ code: "BULL_CREDIT_WALLET_GAS_MISMATCH", status: 409 }),
  );

  await expect(journal.confirm("order-1", "not-a-function" as never)).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_BASE_RPC_REQUIRED" && e.status === 409,
  );
});
