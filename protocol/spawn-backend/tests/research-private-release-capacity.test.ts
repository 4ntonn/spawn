import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { PrivateResearchDestination, PrivateResearchSource, privateReleaseOffer } from "../src/core/research-private-release.mjs";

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

// The source side: one PrivateResearchSource sends to a real destination that
// accepts each offer and later revokes it after the text arrived.
describe("research-private-release source send capacity", () => {
  const source = { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" };
  const record = (n: number | string) => ({
    selection_id: hash("sel-" + n),
    approval_sha256: hash("app-1"),
    record_sha256: hash("rec-1"),
    source,
    approval: {
      recipient,
      assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
      purpose: "research",
      expires_at_ms: 50_000,
    },
    source_pin: { room_revision: 1, sha256: hash(text), size_bytes: Buffer.byteLength(text, "utf8") },
  });
  let sourceDb: DatabaseSync;
  afterEach(() => sourceDb?.close());
  const setup = () => {
    const dest = open();
    sourceDb = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => sourceDb.prepare(q).all(...(p as never[])) };
    const records = new Map<string, ReturnType<typeof record>>();
    let receives = 0;
    let lose = false;
    const src = new PrivateResearchSource(
      sql,
      hash,
      {
        ...ports,
        selectionPhase: (_s: unknown, o: { selection_id: string }, fn: (r: unknown, t: string) => unknown) =>
          fn(structuredClone(records.get(o.selection_id)), text),
        remote: {
          permit: async (o: unknown) => dest.permit(o, "svc"),
          receive: async (o: unknown, p: unknown, t: string) => {
            receives++;
            if (lose) throw new Error("lost before the destination commit");
            return dest.receive(o, p, t, "svc");
          },
          observe: async (o: unknown) => dest.observe(o, "svc"),
        },
      },
      () => now,
    );
    const send = async (n: number | string) => {
      const r = record(n);
      records.set(r.selection_id, r);
      const o = privateReleaseOffer(r);
      dest.accept(o, "owner-b");
      const result = await src.send(o, "owner-a");
      // The recipient has read and revokes, so the destination frees its slot.
      dest.revoke(o, "owner-b");
      return result;
    };
    return {
      src,
      send,
      offer: (n: number | string) => privateReleaseOffer(record(n)),
      lose: (value: boolean) => (lose = value),
      get receives() {
        return receives;
      },
    };
  };

  it("frees the slot of a recorded send", async () => {
    const h = setup();
    for (let i = 0; i < 512; i++) expect((await h.send(i)).state).toBe("recorded");
    expect((await h.send("fresh")).state).toBe("recorded");
    // A recorded original is still found and never sent again.
    const before = h.receives;
    expect((await h.src.send(h.offer(0), "owner-a")).state).toBe("recorded");
    expect(h.receives).toBe(before);
  });

  it("still counts sends whose outcome is unknown", async () => {
    const h = setup();
    h.lose(true);
    for (let i = 0; i < 512; i++) expect((await h.send(i)).state).toBe("issued_unknown");
    h.lose(false);
    await expect(h.send("fresh")).rejects.toThrow("PRIVATE_RELEASE_CAPACITY");
  });

  it("still counts an unreadable row", async () => {
    const h = setup();
    for (let i = 0; i < 512; i++) await h.send(i);
    sourceDb.prepare("UPDATE research_private_issued_v1 SET body='{not valid json'").run();
    await expect(h.send("fresh")).rejects.toThrow("PRIVATE_RELEASE_CAPACITY");
  });
});
