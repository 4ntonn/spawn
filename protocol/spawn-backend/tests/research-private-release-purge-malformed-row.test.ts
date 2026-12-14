import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { PrivateResearchDestination } from "../src/core/research-private-release.mjs";

const hash = (value: unknown) =>
  "sha256:" +
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");

const text = "selected private finding";
const offer = {
  version: "spawn.research.private-release.v1",
  selection_id: hash("sel-1"),
  approval_sha256: hash("app-1"),
  record_sha256: hash("rec-1"),
  source: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a", revision: 1 },
  recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b", revision: 2 },
  assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
  purpose: "research",
  source_sha256: hash(text),
  size_bytes: Buffer.byteLength(text, "utf8"),
  expires_at_ms: 2000,
};

const ports = {
  qualification: (o: { expires_at_ms: number }) => ({
    policy_sha256: hash("policy-1"),
    expires_at_ms: o.expires_at_ms + 10_000,
  }),
  ownerPhase: (_s: unknown, _a: unknown, _op: string, fn: () => unknown) => fn(),
  servicePhase: (_s: unknown, _o: unknown, _op: string, fn: () => unknown) => fn(),
};

let db: DatabaseSync | undefined;
afterEach(() => db?.close());

function received() {
  db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  const setup = new PrivateResearchDestination(sql, hash, ports, () => 1000);
  setup.accept(offer, "owner-b");
  const permit = setup.permit(offer, "svc");
  setup.receive(offer, permit, text, "svc");
  return sql;
}

describe("research-private-release purge beside an unreadable row", () => {
  it("reports a text-bearing row whose body is not a JSON object as PRIVATE_RELEASE_CORRUPT", () => {
    for (const body of ["{not valid json", "7", "null"]) {
      const sql = received();
      sql.exec(
        "INSERT INTO research_private_received_v1 VALUES(?,?,?,?,?)",
        hash("other"),
        "owner-b",
        "proj-b",
        body,
        "other secret",
      );
      const dest = new PrivateResearchDestination(sql, hash, ports, () => 5000);
      expect(() => dest.purge(offer.recipient, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
      db?.close();
      db = undefined;
    }
  });

  it("still purges a sound expired row and ignores an unreadable row holding no text", () => {
    const sql = received();
    sql.exec(
      "INSERT INTO research_private_received_v1 VALUES(?,?,?,?,NULL)",
      hash("other"),
      "owner-b",
      "proj-b",
      "{not valid json",
    );
    expect(new PrivateResearchDestination(sql, hash, ports, () => 1500).purge(offer.recipient, "owner-b"))
      .toEqual({ purged: 0 });
    expect(new PrivateResearchDestination(sql, hash, ports, () => 5000).purge(offer.recipient, "owner-b"))
      .toEqual({ purged: 1 });
    const row = sql.exec(
      "SELECT selected_text FROM research_private_received_v1 WHERE id=?",
      hash(offer),
    )[0] as { selected_text: string | null };
    expect(row.selected_text).toBeNull();
  });
});
