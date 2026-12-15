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

let db: DatabaseSync;
const open = () => {
  db = new DatabaseSync(":memory:");
  return { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
};
afterEach(() => db?.close());

function tamper(sql: ReturnType<typeof open>, mutate: (body: Record<string, unknown>) => void) {
  const row = sql.exec("SELECT body FROM research_private_received_v1")[0] as { body: string };
  const body = JSON.parse(row.body);
  mutate(body);
  sql.exec("UPDATE research_private_received_v1 SET body=?", JSON.stringify(body));
}

describe("research-private-release destination state binding", () => {
  it("reports an accepted row carrying a received time as corrupt, not as a receipt", () => {
    const sql = open();
    const dest = new PrivateResearchDestination(sql, hash, ports, () => 1000);
    dest.accept(offer, "owner-b");
    tamper(sql, (body) => {
      body.permit_sha256 = hash("permit-1");
      body.issued_at_ms = 1000;
      body.valid_until_ms = 2000;
      body.received_at_ms = 1500;
    });
    expect(() => dest.observe(offer, "svc")).toThrow("PRIVATE_RELEASE_CORRUPT");
  });

  it("reports a received row without its received time or text as corrupt", () => {
    const sql = open();
    const dest = new PrivateResearchDestination(sql, hash, ports, () => 1000);
    dest.accept(offer, "owner-b");
    const permit = dest.permit(offer, "svc");
    dest.receive(offer, permit, text, "svc");
    expect(dest.observe(offer, "svc")).toMatchObject({ received_at_ms: 1000 });
    tamper(sql, (body) => {
      body.received_at_ms = null;
    });
    expect(() => dest.observe(offer, "svc")).toThrow("PRIVATE_RELEASE_CORRUPT");
    expect(() => dest.read(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
  });

  it("reports an unknown destination state as corrupt", () => {
    const sql = open();
    const dest = new PrivateResearchDestination(sql, hash, ports, () => 1000);
    dest.accept(offer, "owner-b");
    tamper(sql, (body) => {
      body.state = "bogus";
    });
    expect(() => dest.observe(offer, "svc")).toThrow("PRIVATE_RELEASE_CORRUPT");
    expect(() => dest.revoke(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
  });
});
