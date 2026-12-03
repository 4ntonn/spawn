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

  it("reports a source row with missing/malformed permit or invalid state as PRIVATE_RELEASE_CORRUPT", async () => {
    const malformedSourceRows = [
      JSON.stringify({ offer, offer_sha256: hash(offer), permit: null, state: "issued_unknown", receipt: null }),
      JSON.stringify({ offer, offer_sha256: hash(offer), permit: { permit_sha256: "bad" }, state: "issued_unknown", receipt: null }),
      JSON.stringify({
        offer,
        offer_sha256: hash(offer),
        permit: { permit_sha256: hash("p1"), issued_at_ms: 1000, valid_until_ms: 2000 },
        state: "bogus",
        receipt: null,
      }),
    ];
    for (const body of malformedSourceRows) {
      const sql = open();
      const observedReceipt = {
        offer_sha256: hash(offer),
        permit_sha256: hash("p1"),
        source_sha256: offer.source_sha256,
        size_bytes: offer.size_bytes,
        received_at_ms: 1500,
      };
      const source = new PrivateResearchSource(
        sql,
        hash,
        { ...ports, remote: { observe: async () => observedReceipt } },
        () => 1500,
      );
      expect(source.status(offer, "owner-a")).toBeNull();
      sql.exec(
        "INSERT INTO research_private_issued_v1 VALUES(?,?,?,?)",
        hash(offer),
        "owner-a",
        "proj-a",
        body,
      );
      expect(() => source.status(offer, "owner-a")).toThrow("PRIVATE_RELEASE_CORRUPT");
      await expect(source.reconcile(offer, "owner-a")).rejects.toThrow("PRIVATE_RELEASE_CORRUPT");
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
  it("reports a sha-matching row with a missing offer as PRIVATE_RELEASE_CORRUPT, not a raw error", () => {
    // Destination: offer_sha256 matches this row, but `offer` is absent, so
    // #load hashed undefined instead of failing PRIVATE_RELEASE_CORRUPT.
    const sql = open();
    const dest = new PrivateResearchDestination(sql, hash, ports, () => 1000);
    dest.accept(offer, "owner-b");
    sql.exec(
      "UPDATE research_private_received_v1 SET body=?",
      JSON.stringify({
        offer_sha256: hash(offer),
        policy_sha256: hash("policy-1"),
        state: "accepted",
        permit_sha256: null,
        issued_at_ms: null,
        valid_until_ms: null,
        received_at_ms: null,
      }),
    );
    expect(() => dest.accept(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
    expect(() => dest.permit(offer, "svc")).toThrow("PRIVATE_RELEASE_CORRUPT");
    expect(() => dest.observe(offer, "svc")).toThrow("PRIVATE_RELEASE_CORRUPT");
    expect(() => dest.read(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
    expect(() => dest.revoke(offer, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
  });

  it("reports a source row with a missing offer as PRIVATE_RELEASE_CORRUPT", () => {
    const sql = open();
    const source = new PrivateResearchSource(sql, hash, ports, () => 1000);
    expect(source.status(offer, "owner-a")).toBeNull();
    sql.exec(
      "INSERT INTO research_private_issued_v1 VALUES(?,?,?,?)",
      hash(offer),
      "owner-a",
      "proj-a",
      JSON.stringify({
        offer_sha256: hash(offer),
        permit: { permit_sha256: hash("p1"), issued_at_ms: 1000, valid_until_ms: 2000 },
        state: "issued_unknown",
        receipt: null,
      }),
    );
    expect(() => source.status(offer, "owner-a")).toThrow("PRIVATE_RELEASE_CORRUPT");
  });

});

describe("research-private-release purge of stored rows", () => {
  it("reports a malformed but selected destination row as PRIVATE_RELEASE_CORRUPT", () => {
    // Valid JSON, matches the purge room + expiry filters, but the record
    // shape #save needs is missing — before the fix purge returned
    // {purged: 1} while the expired private text stayed in the row.
    const malformedBodies = [
      JSON.stringify({ offer: { recipient: { room_id: "room-b" }, expires_at_ms: 1000 }, state: "received" }),
      JSON.stringify({ offer: { recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" }, expires_at_ms: 1000 }, state: "received" }),
      // offer_sha256 is a valid digest, but of a *different* offer: without
      // the row-id tie, #save UPDATE matches zero rows and purge silently
      // returns {purged: 1} with the expired text retained.
      JSON.stringify({ offer_sha256: hash({ ...offer, selection_id: hash("sel-2") }), offer: { recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" }, expires_at_ms: 1000 }, state: "received" }),
      // offer_sha256 matches this row, but the recipient owner is not the
      // purge address: #save would have updated the wrong owner's row.
      JSON.stringify({ offer_sha256: hash(offer), offer: { recipient: { owner_id: "owner-x", project_id: "proj-b", room_id: "room-b" }, expires_at_ms: 1000 }, state: "received" }),
    ];
    for (const body of malformedBodies) {
      const sql = open();
      const dest = new PrivateResearchDestination(sql, hash, ports, () => 5000);
      dest.accept(offer, "owner-b");
      sql.exec("UPDATE research_private_received_v1 SET body=?, selected_text=?", body, "secret text");
      expect(() => dest.purge(offer.recipient, "owner-b")).toThrow("PRIVATE_RELEASE_CORRUPT");
      expect(sql.exec("SELECT selected_text FROM research_private_received_v1")[0].selected_text).toBe("secret text");
    }
  });

  it("still purges a sound expired row", () => {
    const sql = open();
    const expiredOffer = { ...offer, expires_at_ms: 2000 };
    const setup = new PrivateResearchDestination(sql, hash, ports, () => 1000);
    setup.accept(expiredOffer, "owner-b");
    const permit = setup.permit(expiredOffer, "svc");
    setup.receive(expiredOffer, permit, text, "svc");
    const dest = new PrivateResearchDestination(sql, hash, ports, () => 5000);
    expect(dest.purge(expiredOffer.recipient, "owner-b")).toEqual({ purged: 1 });
    const row = sql.exec("SELECT selected_text, body FROM research_private_received_v1")[0];
    expect(row.selected_text).toBeNull();
    expect(JSON.parse(String(row.body)).state).toBe("expired");
  });
});
