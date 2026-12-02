import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { indexLocalResearchDelivery, localResearchCapacity, prepareLocalResearchCapacity } from "../src/core/research-local-capacity.mjs";

function makeDb() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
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
});
