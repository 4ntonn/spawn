import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DomainError, type SqlLike } from "../src/common";
import { BaseBullValidityJournal } from "../src/external-work/bull-base-validity-journal";

function makeJournal() {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec: <T = Record<string, unknown>>(q: string, ...params: unknown[]) =>
      db.prepare(q).all(...(params as any[])) as unknown as Iterable<T>,
  };
  return new BaseBullValidityJournal(sql, (fn) => fn(), { resolve: () => null });
}

describe("BaseBullValidityJournal boundary guards", () => {
  it("status, claimAuthorization, and retainAuthorization reject invalid/non-bindable orderId and slot with DomainError instead of raw SQLite TypeError", () => {
    const journal = makeJournal();
    const { proxy: revoked, revoke } = Proxy.revocable({}, {});
    revoke();

    for (const badOrder of [null, undefined, {}, [], revoked, "bad/id"]) {
      expect(() => journal.status(badOrder as any, "approve")).toThrow(DomainError);
      expect(() => journal.status(badOrder as any, "approve")).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
      expect(() => journal.claimAuthorization("s", badOrder as any, "approve")).toThrow(
        "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED",
      );
      expect(() =>
        journal.retainAuthorization("s", badOrder as any, "approve", "sha256:" + "0".repeat(64), "0x"),
      ).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    }

    for (const badSlot of [null, undefined, {}, [], revoked, "unknown"]) {
      expect(() => journal.status("order-1", badSlot as any)).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
      expect(() => journal.claimAuthorization("s", "order-1", badSlot as any)).toThrow(
        "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED",
      );
      expect(() =>
        journal.retainAuthorization("s", "order-1", badSlot as any, "sha256:" + "0".repeat(64), "0x"),
      ).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    }
  });

  it("status rejects invalid observedBlock (NaN, negative, float, non-number) with BULL_BASE_ORIGINAL_VALIDITY_REQUIRED", () => {
    const journal = makeJournal();
    for (const badBlock of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, "100", {}]) {
      expect(() => journal.status("order-1", "approve", badBlock as any)).toThrow(
        "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED",
      );
    }
    expect(journal.status("order-1", "approve", 100)).toBeNull();
  });

  it("reserve rejects revoked Proxy, prototype-inherited, accessor, or non-object window/pool inputs with DomainError", () => {
    const journal = makeJournal();
    const { proxy: revokedWindow, revoke: r1 } = Proxy.revocable({ firstBlock: 1, lastBlock: 10 }, {});
    r1();
    const { proxy: revokedPool, revoke: r2 } = Proxy.revocable({}, {});
    r2();

    const inheritedWindow = Object.create({ firstBlock: 1, lastBlock: 10 });
    const getterWindow = {
      firstBlock: 1,
      get lastBlock() {
        return 10;
      },
    };
    const throwingPool = {
      get pool() {
        throw new Error("BOOM");
      },
    };

    for (const badWin of [null, undefined, [], revokedWindow, inheritedWindow, getterWindow, { firstBlock: -1, lastBlock: 10 }]) {
      expect(() => journal.reserve("s", "order-1", "approve", badWin as any)).toThrow(
        "BULL_BASE_ORIGINAL_VALIDITY_REQUIRED",
      );
    }

    for (const badPool of [null, [], "bad", revokedPool, throwingPool]) {
      expect(() =>
        journal.reserve("s", "order-1", "approve", { firstBlock: 1, lastBlock: 10 }, badPool as any),
      ).toThrow("BULL_BASE_ORIGINAL_VALIDITY_REQUIRED");
    }
  });
});
