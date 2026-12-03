import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { indexLocalResearchDelivery, localResearchCapacity, prepareLocalResearchCapacity } from "../src/core/research-local-capacity.mjs";

function makeDb() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  return { db, sql };
}

function makeTransportDb() {
  const { db, sql } = makeDb();
  db.exec(`
    CREATE TABLE research_outbox_v1(ns TEXT NOT NULL, id TEXT NOT NULL, thread TEXT NOT NULL, seq INTEGER NOT NULL, target TEXT NOT NULL, packet TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL);
    CREATE TABLE research_inbox_v1(ns TEXT NOT NULL, coordinator TEXT NOT NULL, id TEXT NOT NULL, thread TEXT NOT NULL, seq INTEGER NOT NULL, packet TEXT NOT NULL);
    CREATE TABLE research_thread_v1(ns TEXT NOT NULL, thread TEXT NOT NULL, body TEXT NOT NULL);
    CREATE TABLE research_workspace_consents_v1(ns TEXT NOT NULL, ref TEXT NOT NULL, decision TEXT NOT NULL, body TEXT NOT NULL);
  `);
  prepareLocalResearchCapacity(sql, []);
  return { db, sql };
}

describe("research-local-capacity input and table guards", () => {
  it("rejects prototype-inherited kinds, unknown kinds, sparse scopes, and empty namespaces in prepareLocalResearchCapacity", () => {
    const { db, sql } = makeDb();
    try {
      const sparseScopes = new Array(1);
      expect(() => prepareLocalResearchCapacity(sql, null as never)).toThrow("RESEARCH_CAPACITY_SCOPE");
      expect(() => prepareLocalResearchCapacity(sql, sparseScopes as never)).toThrow("RESEARCH_CAPACITY_SCOPE");
      expect(() => prepareLocalResearchCapacity(sql, [["toString", "ns-a"]])).toThrow("RESEARCH_CAPACITY_SCOPE");
      expect(() => prepareLocalResearchCapacity(sql, [["constructor", "ns-a"]])).toThrow("RESEARCH_CAPACITY_SCOPE");
      expect(() => prepareLocalResearchCapacity(sql, [["unknown", "ns-a"]])).toThrow("RESEARCH_CAPACITY_SCOPE");
      expect(() => prepareLocalResearchCapacity(sql, [["outbox", ""]])).toThrow("RESEARCH_CAPACITY_SCOPE");
      expect(() => prepareLocalResearchCapacity(sql, [["outbox", 123 as never]])).toThrow("RESEARCH_CAPACITY_SCOPE");
    } finally {
      db.close();
    }
  });

  it("rejects empty/non-string namespaces and handles uninitialized tables safely in localResearchCapacity", () => {
    const { db, sql } = makeDb();
    try {
      prepareLocalResearchCapacity(sql, []);
      expect(() => localResearchCapacity(sql, "outbox", "", 1000)).toThrow("RESEARCH_CAPACITY_SCOPE");
      expect(() => localResearchCapacity(sql, "outbox", null as never, 1000)).toThrow("RESEARCH_CAPACITY_SCOPE");
      // Before authoritative outbox/inbox/consent tables exist, an unbackfilled namespace has 0 rows.
      expect(localResearchCapacity(sql, "outbox", JSON.stringify(["proj", "room"]), 1000)).toBe(0);
    } finally {
      db.close();
    }
  });

  it("rejects malformed workspace, coordinator, or packet shapes in indexLocalResearchDelivery with typed errors", () => {
    const { db, sql } = makeDb();
    try {
      prepareLocalResearchCapacity(sql, []);
      expect(() => indexLocalResearchDelivery(sql, "", "coord", null as never, false)).toThrow(
        "RESEARCH_CAPACITY_SCOPE",
      );
      expect(() => indexLocalResearchDelivery(sql, "ws", "", null as never, false)).toThrow(
        "RESEARCH_CAPACITY_SCOPE",
      );
      expect(() => indexLocalResearchDelivery(sql, "ws", "coord", null as never, false)).toThrow(
        "RESEARCH_CAPACITY_SCOPE",
      );
      expect(() => indexLocalResearchDelivery(sql, "ws", "coord", { envelope: null } as never, true)).toThrow(
        "RESEARCH_CAPACITY_SCOPE",
      );
    } finally {
      db.close();
    }
  });

  it("reports invalid stored JSON as RESEARCH_WORKSPACE_THREAD_CORRUPT during terminal indexing", () => {
    const { db, sql } = makeTransportDb();
    try {
      db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)")
        .run("coord", "del-1", "thread-1", 1, '["p","r"]', "{not-json", "delivered", 1);
      expect(() => indexLocalResearchDelivery(sql, "ws", "coord", { envelope: { thread_id: "thread-1" } }, true))
        .toThrow("RESEARCH_WORKSPACE_THREAD_CORRUPT");
    } finally {
      db.close();
    }
  });

  it("retires proven terminal deliveries while retaining the consent whose grant reference is missing", () => {
    const { db, sql } = makeTransportDb();
    const coordinator = '["p","coord"]', target = '["p","r"]', thread = "thread-1", expiry = 2000;
    const scopes = [["outbox", coordinator], ["inbox", target], ["consent", "ws"]];
    const counts = () => scopes.map(([kind, ns]) => localResearchCapacity(sql, kind, ns, expiry));
    try {
      db.prepare("INSERT INTO research_thread_v1 VALUES(?,?,?)").run(coordinator, thread, '{"state":"requested"}');
      for (const [i, id] of ["sound", "missing-ref"].entries()) {
        const ref = "grant-" + id, decision = "decision-" + id;
        const envelope = { thread_id: thread, expires_at_ms: expiry, grant: i === 0 ? { ref } : {}, disclosure: { decision_ref: decision } };
        const packet = JSON.stringify({ delivery_id: id, envelope_sha256: id, envelope });
        const consent = { envelope_sha256: id, grant: { coordinator: { project_ref: "p", room_ref: "coord" }, thread_id: thread,
          expires_at_ms: expiry }, disclosure: { expires_at_ms: expiry } };
        db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)").run(coordinator, id, thread, i + 1, target, packet, "delivered", 1);
        db.prepare("INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)").run(target, coordinator, id, thread, i + 1, packet);
        db.prepare("INSERT INTO research_workspace_consents_v1 VALUES(?,?,?,?)").run("ws", ref, decision, JSON.stringify(consent));
      }
      prepareLocalResearchCapacity(sql, scopes);
      expect(counts()).toEqual([2, 2, 2]);

      db.exec("BEGIN");
      db.prepare("UPDATE research_thread_v1 SET body=? WHERE ns=? AND thread=?").run('{"state":"decline"}', coordinator, thread);
      indexLocalResearchDelivery(sql, "ws", coordinator, { envelope: { thread_id: thread } }, true);
      db.exec("COMMIT");

      expect(counts()).toEqual([0, 0, 1]);
      expect(db.prepare("SELECT id FROM research_capacity_v1 WHERE kind='consent' AND until_ms>?").all(expiry))
        .toEqual([{ id: "grant-missing-ref" }]);
    } finally {
      db.close();
    }
  });
});
