import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { DomainError, type SqlLike } from "../src/common";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import { BullBaseBuyerWalletJournal } from "../src/external-work/bull-base-buyer-wallet";
import { CircleBuyerChallengeJournal } from "../src/external-work/bull-circle-buyer-challenge";
import { CircleBuyerSignOnlyProvider } from "../src/external-work/bull-circle-buyer-provider";

function makeMemorySql(): SqlLike {
  const db = new DatabaseSync(":memory:");
  return { exec: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => db.prepare(q).all(...(p as any[])) as T[] };
}

it("rejects non-bindable orderId, step, and revoked Proxy inputs before touching SQLite", async () => {
  const sql = makeMemorySql();
  const atomic = <T>(fn: () => T) => fn();
  const orders = new BullFundedOrderStore(sql, atomic);
  const buyer = new BullBaseBuyerWalletJournal(sql, atomic, orders);
  const journal = new CircleBuyerChallengeJournal(sql, atomic, buyer, { resolve: () => null });
  const provider = new CircleBuyerSignOnlyProvider(journal, {
    credentials: () => null,
    fetch: async () => new Response(),
  });

  await expect(provider.create("s", "order-1", {} as any)).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED" && e.status === 409,
  );

  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  await expect(provider.presentation("s", revoked.proxy as any, "approve")).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_ORIGINAL_CHALLENGE_REQUIRED" && e.status === 409,
  );
});

it("rejects Array-backed and revoked Proxy credentials before issuing any provider fetch", async () => {
  const fakeJournal = {
    reserve: () => ({ requestId: "r1", state: "reserved" }),
    providerContext: () => ({
      requestId: "r1",
      traceId: "t1",
      scope: { walletId: "w1", providerUserId: "u1", walletAddress: "0x" + "11".repeat(20) },
    }),
  } as any;

  let fetchCalls = 0;
  const arrayProvider = new CircleBuyerSignOnlyProvider(fakeJournal, {
    credentials: () => Object.assign([], { apiKey: "secret-key", userToken: "secret-token" }) as any,
    fetch: async () => {
      fetchCalls++;
      return new Response();
    },
  });
  await expect(arrayProvider.create("s", "order-1", "approve")).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED" && e.status === 409,
  );
  expect(fetchCalls).toBe(0);

  const revokedCreds = Proxy.revocable({ apiKey: "secret-key", userToken: "secret-token" }, {});
  revokedCreds.revoke();
  const proxyProvider = new CircleBuyerSignOnlyProvider(fakeJournal, {
    credentials: () => revokedCreds.proxy as any,
    fetch: async () => {
      fetchCalls++;
      return new Response();
    },
  });
  await expect(proxyProvider.create("s", "order-1", "approve")).rejects.toSatisfy(
    (e: unknown) => e instanceof DomainError && e.code === "BULL_CIRCLE_PROVIDER_SESSION_REQUIRED" && e.status === 409,
  );
  expect(fetchCalls).toBe(0);
});
