import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { PrivateResearchDestination, PrivateResearchSource, privateReleaseOffer } from "../src/core/research-private-release.mjs";

const hash = (value: unknown) =>
  "sha256:" +
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");

const digest = (label: string) => hash(label);

function makeOffer(expiresAtMs = 50_000) {
  const text = "selected private finding";
  return {
    text,
    offer: {
      version: "spawn.research.private-release.v1",
      selection_id: digest("sel-1"),
      approval_sha256: digest("app-1"),
      record_sha256: digest("rec-1"),
      source: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a", revision: 1 },
      recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b", revision: 2 },
      assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
      purpose: "research",
      source_sha256: hash(text),
      size_bytes: Buffer.byteLength(text, "utf8"),
      expires_at_ms: expiresAtMs,
    },
  };
}

function makePorts() {
  return {
    qualification: (o: { expires_at_ms: number }) => ({
      policy_sha256: digest("policy-1"),
      expires_at_ms: o.expires_at_ms + 10_000,
    }),
    ownerPhase: (_subject: unknown, _addr: unknown, _action: string, fn: () => unknown) => fn(),
    servicePhase: (_service: unknown, _offer: unknown, _action: string, fn: () => unknown) => fn(),
  };
}

describe("research-private-release clock and offer guards", () => {
  it("preserves method-style clock binding and normalizes non-callable clocks", () => {
    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    try {
      const { offer, text } = makeOffer(50_000);
      const dest = new PrivateResearchDestination(sql, hash, makePorts(), function (this: { clockValue: number }) {
        return this.clockValue;
      });
      dest.clockValue = 1000;
      dest.accept(offer, "owner-b");
      const permit = dest.permit(offer, "svc");
      dest.receive(offer, permit, text, "svc");
      expect(dest.read(offer, "owner-b")).toBe(text);
      for (const clock of [null, 0, "not-a-function", {}]) {
        dest.now = clock;
        expect(() => dest.read(offer, "owner-b")).toThrow("PRIVATE_RELEASE_EXPIRED");
      }
    } finally {
      db.close();
    }
  });

  it("rejects null or structurally malformed records in privateReleaseOffer with PRIVATE_RELEASE_OFFER", () => {
    expect(() => privateReleaseOffer(null as never)).toThrow("PRIVATE_RELEASE_OFFER");
    expect(() => privateReleaseOffer({} as never)).toThrow("PRIVATE_RELEASE_OFFER");
    expect(() =>
      privateReleaseOffer({
        selection_id: digest("sel"),
        approval_sha256: digest("app"),
        record_sha256: digest("rec"),
        source: null,
        approval: {},
        source_pin: {},
      } as never),
    ).toThrow("PRIVATE_RELEASE_OFFER");
  });

  it("refuses non-integer/non-finite/negative clocks in purge instead of wiping active unexpired releases", () => {
    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    try {
      let nowVal: unknown = 1000;
      const dest = new PrivateResearchDestination(sql, hash, makePorts(), () => nowVal);
      const { offer, text } = makeOffer(50_000);
      dest.accept(offer, "owner-b");
      const permit = dest.permit(offer, "svc");
      dest.receive(offer, permit, text, "svc");

      for (const badNow of [Number.POSITIVE_INFINITY, Number.NaN, -1, "2026-12-01"]) {
        nowVal = badNow;
        expect(() => dest.purge(offer.recipient, "owner-b")).toThrow("PRIVATE_RELEASE_EXPIRED");
      }

      // Active unexpired text must still be intact and readable once clock is valid.
      nowVal = 2000;
      expect(dest.read(offer, "owner-b")).toBe(text);
    } finally {
      db.close();
    }
  });

  it("rejects invalid or expired second clock reads in permit and negative clocks in source send", async () => {
    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    try {
      const { offer } = makeOffer(50_000);
      let calls = 0;
      const dest = new PrivateResearchDestination(sql, hash, makePorts(), () => {
        calls++;
        // #fresh(o) reads 1000, then permit() reads 60_000 (past expiry) on the second call
        return calls === 1 || calls === 2 ? 1000 : 60_000;
      });
      dest.accept(offer, "owner-b"); // calls === 1
      // permit(): #fresh reads calls===2 (1000), second read gets 60_000 (>= offer.expires_at_ms)
      expect(() => dest.permit(offer, "svc")).toThrow("PRIVATE_RELEASE_EXPIRED");

      const source = new PrivateResearchSource(
        sql,
        hash,
        {
          ...makePorts(),
          selectionPhase: (_sub: unknown, _o: unknown, fn: (rec: unknown, text: string) => unknown) =>
            fn(
              {
                selection_id: offer.selection_id,
                approval_sha256: offer.approval_sha256,
                record_sha256: offer.record_sha256,
                source: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" },
                approval: {
                  recipient: offer.recipient,
                  assignment: offer.assignment,
                  purpose: offer.purpose,
                  expires_at_ms: offer.expires_at_ms,
                },
                source_pin: {
                  room_revision: 1,
                  sha256: offer.source_sha256,
                  size_bytes: offer.size_bytes,
                },
              },
              "selected private finding",
            ),
          remote: {
            permit: async () => {
              throw new Error("should not reach remote.permit on negative clock");
            },
          },
        },
        () => -1,
      );
      await expect(source.send(offer, "owner-a")).rejects.toThrow("PRIVATE_RELEASE_EXPIRED");
    } finally {
      db.close();
    }
  });

  it("fails closed on zero or throwing clocks in PrivateResearchDestination and PrivateResearchSource", async () => {
    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    try {
      const { offer } = makeOffer(50_000);
      const zeroDest = new PrivateResearchDestination(sql, hash, makePorts(), () => 0);
      expect(() => zeroDest.accept(offer, "owner-b")).toThrow("PRIVATE_RELEASE_EXPIRED");
      expect(() => zeroDest.purge(offer.recipient, "owner-b")).toThrow("PRIVATE_RELEASE_EXPIRED");

      const throwingDest = new PrivateResearchDestination(sql, hash, makePorts(), () => {
        throw new Error("clock unavailable");
      });
      expect(() => throwingDest.accept(offer, "owner-b")).toThrow("PRIVATE_RELEASE_EXPIRED");
      expect(() => throwingDest.purge(offer.recipient, "owner-b")).toThrow("PRIVATE_RELEASE_EXPIRED");

      const makeSource = (clock: () => number) =>
        new PrivateResearchSource(
          sql,
          hash,
          {
            ...makePorts(),
            selectionPhase: (_sub: unknown, _o: unknown, fn: (rec: unknown, text: string) => unknown) =>
              fn(
                {
                  selection_id: offer.selection_id,
                  approval_sha256: offer.approval_sha256,
                  record_sha256: offer.record_sha256,
                  source: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" },
                  approval: {
                    recipient: offer.recipient,
                    assignment: offer.assignment,
                    purpose: offer.purpose,
                    expires_at_ms: offer.expires_at_ms,
                  },
                  source_pin: {
                    room_revision: 1,
                    sha256: offer.source_sha256,
                    size_bytes: offer.size_bytes,
                  },
                },
                "selected private finding",
              ),
            remote: {
              permit: async () => {
                throw new Error("should not reach remote.permit on invalid clock");
              },
            },
          },
          clock,
        );

      await expect(makeSource(() => 0).send(offer, "owner-a")).rejects.toThrow("PRIVATE_RELEASE_EXPIRED");
      await expect(
        makeSource(() => {
          throw new Error("clock unavailable");
        }).send(offer, "owner-a"),
      ).rejects.toThrow("PRIVATE_RELEASE_EXPIRED");
    } finally {
      db.close();
    }
  });
});
