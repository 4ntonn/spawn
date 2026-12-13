import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM module
import { indexLocalResearchDelivery, prepareLocalResearchCapacity } from "../src/core/research-local-capacity.mjs";

function makeSql() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  return { db, sql };
}

describe("research-local-capacity input and single-read guards", () => {
  it("normalizes revoked proxies and throwing getters in prepareLocalResearchCapacity to RESEARCH_CAPACITY_SCOPE", () => {
    const { db, sql } = makeSql();
    try {
      const revocable = Proxy.revocable([], {});
      revocable.revoke();
      const throwingSlot: unknown[] = ["outbox", "ns-1"];
      Object.defineProperty(throwingSlot, 0, {
        enumerable: true,
        configurable: true,
        get() {
          throw new TypeError("slot getter failed");
        },
      });
      const throwingLength = new Proxy([], {
        get(target, prop, receiver) {
          if (prop === "length") throw new TypeError("length failed");
          return Reflect.get(target, prop, receiver);
        },
      });
      const hostileErr = Object.defineProperty({}, "message", {
        get() {
          throw new Error("message getter boom");
        },
      });
      const throwsRevokedProxy: unknown[] = ["outbox", "ns-1"];
      Object.defineProperty(throwsRevokedProxy, 0, {
        enumerable: true,
        configurable: true,
        get() {
          throw revocable.proxy;
        },
      });
      const throwsHostileErr: unknown[] = ["outbox", "ns-1"];
      Object.defineProperty(throwsHostileErr, 0, {
        enumerable: true,
        configurable: true,
        get() {
          throw hostileErr;
        },
      });

      for (const badScopes of [
        revocable.proxy,
        throwingLength,
        [revocable.proxy],
        [throwingSlot],
        [throwsRevokedProxy],
        [throwsHostileErr],
      ]) {
        expect(() => prepareLocalResearchCapacity(sql, badScopes)).toThrow("RESEARCH_CAPACITY_SCOPE");
      }

      // Single-read tuple slots: getters must only be evaluated once
      let kindReads = 0;
      let nsReads = 0;
      const singleReadEntry: unknown[] = ["outbox", "ns-1"];
      Object.defineProperty(singleReadEntry, 0, {
        enumerable: true,
        configurable: true,
        get() {
          kindReads++;
          if (kindReads > 1) throw new Error("kind read twice");
          return "outbox";
        },
      });
      Object.defineProperty(singleReadEntry, 1, {
        enumerable: true,
        configurable: true,
        get() {
          nsReads++;
          if (nsReads > 1) throw new Error("ns read twice");
          return "ns-1";
        },
      });
      prepareLocalResearchCapacity(sql, [singleReadEntry]);
      expect(kindReads).toBe(1);
      expect(nsReads).toBe(1);
    } finally {
      db.close();
    }
  });

  it("normalizes revoked proxies, arrays, and throwing getters in indexLocalResearchDelivery and reads fields once", () => {
    const { db, sql } = makeSql();
    try {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      const throwingPacket = Object.defineProperty({}, "envelope", {
        enumerable: true,
        get() {
          throw new TypeError("envelope getter failed");
        },
      });
      const throwingTarget = Object.defineProperty({}, "project_ref", {
        enumerable: true,
        get() {
          throw new TypeError("project_ref getter failed");
        },
      });
      const hostileErr = Object.defineProperty({}, "message", {
        get() {
          throw new Error("message getter boom");
        },
      });
      const packetThrowingRevoked = Object.defineProperty({}, "envelope", {
        enumerable: true,
        get() {
          throw revocable.proxy;
        },
      });
      const packetThrowingHostile = Object.defineProperty({}, "envelope", {
        enumerable: true,
        get() {
          throw hostileErr;
        },
      });

      for (const badPacket of [
        revocable.proxy,
        [],
        throwingPacket,
        packetThrowingRevoked,
        packetThrowingHostile,
        { envelope: revocable.proxy },
        { envelope: [] },
        { delivery_id: "d1", envelope: { thread_id: "t1", target: throwingTarget, grant: { ref: "g1" } } },
        { delivery_id: "d1", envelope: { thread_id: "t1", target: [], grant: { ref: "g1" } } },
        { delivery_id: "d1", envelope: { thread_id: "t1", target: { project_ref: "p1", room_ref: "r1" }, grant: revocable.proxy } },
      ]) {
        expect(() => indexLocalResearchDelivery(sql, "ws-1", "coord-1", badPacket, false)).toThrow(
          "RESEARCH_CAPACITY_SCOPE",
        );
      }

      // Single-read packet fields on valid terminal=true call
      prepareLocalResearchCapacity(sql, [["outbox", "coord-1"]]);
      db.exec(`CREATE TABLE research_outbox_v1(ns TEXT, id TEXT, thread TEXT, seq INTEGER, target TEXT, packet TEXT, state TEXT, attempts INTEGER);
        CREATE TABLE research_workspace_consents_v1(ns TEXT, ref TEXT, decision TEXT, body TEXT);`);
      let threadReads = 0;
      const singleReadPacket = {
        envelope: {
          get thread_id() {
            threadReads++;
            if (threadReads > 1) throw new Error("thread_id read twice");
            return "thread-1";
          },
        },
      };
      indexLocalResearchDelivery(sql, "ws-1", "coord-1", singleReadPacket, true);
      expect(threadReads).toBe(1);
    } finally {
      db.close();
    }
  });

  it("advances one page per namespace even when a scope is repeated", () => {
    const { db, sql } = makeSql();
    try {
      db.exec(`CREATE TABLE research_thread_v1(ns TEXT, thread TEXT, body TEXT);
        CREATE TABLE research_outbox_v1(ns TEXT, id TEXT, thread TEXT, seq INTEGER, target TEXT, packet TEXT, state TEXT, attempts INTEGER);`);
      const insert = db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)");
      for (let i = 0; i < 200; i++)
        insert.run("main", "delivery-" + String(i).padStart(3, "0"), "thread-" + i, 1, "author", "{}", "delivered", 1);
      // Three entries naming one namespace must still advance a single
      // 64-row page, not three pages (192 rows) in one call.
      prepareLocalResearchCapacity(sql, [["outbox", "main"], ["outbox", "main"], ["outbox", "main"]]);
      const indexed = db.prepare("SELECT COUNT(*) AS n FROM research_capacity_v1 WHERE kind=? AND ns=?").get("outbox", "main") as { n: number };
      expect(indexed.n).toBe(64);
      const cursor = db.prepare("SELECT complete FROM research_capacity_cursor_v1 WHERE kind=? AND ns=?").get("outbox", "main") as { complete: number };
      expect(cursor.complete).toBe(0);
    } finally {
      db.close();
    }
  });
});
