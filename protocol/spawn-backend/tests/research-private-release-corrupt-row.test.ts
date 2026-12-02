import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { PrivateResearchDestination, PrivateResearchSource } from "../src/core/research-private-release.mjs";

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
  expires_at_ms: 50_000,
};

const ports = {
  qualification: (o: { expires_at_ms: number }) => ({
    policy_sha256: hash("policy-1"),
    expires_at_ms: o.expires_at_ms + 10_000,
  }),
  ownerPhase: (_s: unknown, _a: unknown, _op: string, fn: () => unknown) => fn(),
  servicePhase: (_s: unknown, _o: unknown, _op: string, fn: () => unknown) => fn(),
};

const corruptBodies = ["{not valid json", "null", "7"];

let db: DatabaseSync;
const open = () => {
  db = new DatabaseSync(":memory:");
  return { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
};
afterEach(() => db?.close());

describe("research-private-release stored rows", () => {
  it("reports an unparsable destination row as PRIVATE_RELEASE_CORRUPT", () => {
    for (const body of corruptBodies) {
      const sql = open();
      const dest = new PrivateResearchDestination(sql, hash, ports, () => 1000);
      dest.accept(offer, "owner-b");
      sql.exec("UPDATE research_private_received_v1 SET body=?", body);
      expect(() => dest.accept(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
      expect(() => dest.permit(offer, "svc")).toThrow("PRIVATE_RELEASE_CORRUPT");
      expect(() => dest.observe(offer, "svc")).toThrow("PRIVATE_RELEASE_CORRUPT");
      expect(() => dest.read(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
      expect(() => dest.revoke(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
    }
  });

  it("reports an unparsable source row as PRIVATE_RELEASE_CORRUPT", () => {
    for (const body of corruptBodies) {
      const sql = open();
      const source = new PrivateResearchSource(sql, hash, ports, () => 1000);
      expect(source.status(offer, "owner-a")).toBeNull();
      sql.exec(
        "INSERT INTO research_private_issued_v1 VALUES(?,?,?,?)",
        hash(offer),
        "owner-a",
        "proj-a",
        body,
      );
      expect(() => source.status(offer, "owner-a")).toThrow("PRIVATE_RELEASE_CORRUPT");
    }
  });

  it("still serves a sound row", () => {
    const sql = open();
    const dest = new PrivateResearchDestination(sql, hash, ports, () => 1000);
    dest.accept(offer, "owner-b");
    const permit = dest.permit(offer, "svc");
    dest.receive(offer, permit, text, "svc");
    expect(dest.read(offer, "owner-b")).toBe(text);
    expect(dest.observe(offer, "svc")).toMatchObject({ source_sha256: offer.source_sha256 });
  });
});
