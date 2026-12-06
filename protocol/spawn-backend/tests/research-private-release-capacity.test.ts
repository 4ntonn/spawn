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
const recipient = { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b", revision: 2 };
const offer = (n: number | string, expires_at_ms = 50_000) => ({
  version: "spawn.research.private-release.v1",
  selection_id: hash("sel-" + n),
  approval_sha256: hash("app-1"),
  record_sha256: hash("rec-1"),
  source: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a", revision: 1 },
  recipient,
  assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
  purpose: "research",
  source_sha256: hash(text),
  size_bytes: Buffer.byteLength(text, "utf8"),
  expires_at_ms,
});
const ports = {
  qualification: (o: { expires_at_ms: number }) => ({
    policy_sha256: hash("policy-1"),
    expires_at_ms: o.expires_at_ms + 10_000,
  }),
  ownerPhase: (_s: unknown, _a: unknown, _op: string, fn: () => unknown) => fn(),
  servicePhase: (_s: unknown, _o: unknown, _op: string, fn: () => unknown) => fn(),
};

let db: DatabaseSync;
let now = 1000;
const open = () => {
  now = 1000;
  db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  return new PrivateResearchDestination(sql, hash, ports, () => now);
};
afterEach(() => db?.close());
const receiveAll = (dest: any, count: number) => {
  for (let i = 0; i < count; i++) {
    const o = offer(i);
    dest.accept(o, "owner-b");
    dest.receive(o, dest.permit(o, "svc"), text, "svc");
  }
};

describe("research-private-release admission capacity", () => {
  it("frees the slot of a revoked consent", () => {
    const dest = open();
    for (let i = 0; i < 512; i++) {
      dest.accept(offer(i), "owner-b");
      dest.revoke(offer(i), "owner-b");
    }
    expect(dest.accept(offer("fresh"), "owner-b").state).toBe("accepted");
    // The revoked consent itself stays refused.
    expect(() => dest.accept(offer(0), "owner-b")).toThrow("PRIVATE_RELEASE_DENIED");
  });

  it("frees the slot of an expired and purged release and keeps its receipt", () => {
    const dest = open();
    receiveAll(dest, 512);
    const receipt = dest.observe(offer(0), "svc");
    now = 50_000;
    while (dest.purge(recipient, "owner-b").purged > 0);
    expect(dest.accept(offer("fresh", now + 50_000), "owner-b").state).toBe("accepted");
    expect(dest.observe(offer(0), "svc")).toEqual(receipt);
  });

  it("frees the slot of an accepted consent that expired before any text arrived", () => {
    const dest = open();
    for (let i = 0; i < 512; i++) dest.accept(offer(i), "owner-b");
    now = 50_000;
    expect(dest.accept(offer("fresh", now + 50_000), "owner-b").state).toBe("accepted");
  });

  it("still refuses past 512 live consents", () => {
    const dest = open();
    for (let i = 0; i < 512; i++) dest.accept(offer(i), "owner-b");
    expect(() => dest.accept(offer("fresh"), "owner-b")).toThrow("PRIVATE_RELEASE_CAPACITY");
  });

  it("still counts expired releases whose text is not purged yet", () => {
    const dest = open();
    receiveAll(dest, 512);
    now = 50_000;
    expect(() => dest.accept(offer("fresh", now + 50_000), "owner-b")).toThrow("PRIVATE_RELEASE_CAPACITY");
  });

  it("still counts an unreadable row", () => {
    const dest = open();
    for (let i = 0; i < 512; i++) {
      dest.accept(offer(i), "owner-b");
      dest.revoke(offer(i), "owner-b");
    }
    db.prepare("UPDATE research_private_received_v1 SET body='{not valid json'").run();
    expect(() => dest.accept(offer("fresh"), "owner-b")).toThrow("PRIVATE_RELEASE_CAPACITY");
  });
});
