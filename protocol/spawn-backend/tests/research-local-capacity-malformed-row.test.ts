import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { localResearchCapacity, prepareLocalResearchCapacity } from "../src/core/research-local-capacity.mjs";

const ns = (id: string) => JSON.stringify(["project", id]);
const scopes: [string, string][] = [
  ["outbox", ns("main")],
  ["inbox", ns("author")],
  ["consent", "ws"],
];

let db: DatabaseSync | undefined;
afterEach(() => db?.close());

function fixture(overrides: { packet?: string; threadBody?: string; consentBody?: string } = {}) {
  db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  db.exec(`
    CREATE TABLE research_thread_v1(ns TEXT,thread TEXT,body TEXT,PRIMARY KEY(ns,thread));
    CREATE TABLE research_outbox_v1(ns TEXT,id TEXT,thread TEXT,seq INTEGER,target TEXT,packet TEXT,state TEXT,attempts INTEGER,PRIMARY KEY(ns,id));
    CREATE TABLE research_inbox_v1(ns TEXT,id TEXT,coordinator TEXT,thread TEXT,seq INTEGER,packet TEXT,PRIMARY KEY(ns,id));
    CREATE TABLE research_workspace_consents_v1(ns TEXT,ref TEXT,decision TEXT,body TEXT,PRIMARY KEY(ns,ref));
  `);
  const packet = overrides.packet ?? JSON.stringify({
    delivery_id: "delivery-1",
    envelope_sha256: "digest-1",
    envelope: {
      thread_id: "thread-1",
      expires_at_ms: 2000,
      grant: { ref: "grant-1" },
      disclosure: { decision_ref: "decision-1" },
    },
  });
  const consentBody = overrides.consentBody ?? JSON.stringify({
    envelope_sha256: "digest-1",
    grant: {
      coordinator: { project_ref: "project", room_ref: "main" },
      thread_id: "thread-1",
      expires_at_ms: 2000,
    },
    disclosure: { expires_at_ms: 2000 },
  });
  db.prepare("INSERT INTO research_thread_v1 VALUES(?,?,?)")
    .run(ns("main"), "thread-1", overrides.threadBody ?? '{"state":"cancel"}');
  db.prepare("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)")
    .run(ns("main"), "delivery-1", "thread-1", 1, ns("author"), packet, "delivered", 1);
  db.prepare("INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)")
    .run(ns("author"), "delivery-1", ns("main"), "thread-1", 1, packet);
  db.prepare("INSERT INTO research_workspace_consents_v1 VALUES(?,?,?,?)")
    .run("ws", "grant-1", "decision-1", consentBody);
  return sql;
}

function counts(sql: ReturnType<typeof fixture>) {
  prepareLocalResearchCapacity(sql, scopes);
  return scopes.map(([kind, scope]) => localResearchCapacity(sql, kind, scope, 2000));
}

describe("research-local-capacity unreadable retained rows", () => {
  it("retires a proven terminal original whose rows all parse", () => {
    expect(counts(fixture())).toEqual([0, 0, 0]);
  });

  it("keeps every slot when the retained packet is not valid JSON", () => {
    expect(counts(fixture({ packet: "{not valid json" }))).toEqual([1, 1, 1]);
  });

  it("keeps every slot when the retained thread body is not valid JSON", () => {
    expect(counts(fixture({ threadBody: "{not valid json" }))).toEqual([1, 1, 1]);
  });

  it("keeps only the consent slot when the retained consent body is not valid JSON", () => {
    expect(counts(fixture({ consentBody: "{not valid json" }))).toEqual([0, 0, 1]);
  });

  it("keeps every slot when the retained rows are JSON scalars", () => {
    expect(counts(fixture({ packet: "7", threadBody: "7", consentBody: "7" }))).toEqual([1, 1, 1]);
  });
});
