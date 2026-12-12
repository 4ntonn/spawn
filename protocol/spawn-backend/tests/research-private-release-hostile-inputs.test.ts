import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { PrivateResearchDestination, privateReleaseOffer } from "../src/core/research-private-release.mjs";

const hash = (value: unknown) =>
  "sha256:" +
  createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");

const digest = (label: string) => hash(label);

function makeValidRecord() {
  const text = "selected private finding";
  return {
    text,
    record: {
      selection_id: digest("sel-1"),
      approval_sha256: digest("app-1"),
      record_sha256: digest("rec-1"),
      source: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" },
      approval: {
        recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b", revision: 2 },
        assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
        purpose: "research",
        expires_at_ms: 50_000,
      },
      source_pin: {
        room_revision: 1,
        sha256: hash(text),
        size_bytes: Buffer.byteLength(text, "utf8"),
      },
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

describe("research-private-release hostile input normalization", () => {
  it("normalizes revoked proxies and throwing/mutating getters in privateReleaseOffer to PRIVATE_RELEASE_OFFER and reads record sections once", () => {
    const { record } = makeValidRecord();
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    const throwingMessageError = Object.defineProperty({}, "message", {
      enumerable: true,
      get() {
        throw new RangeError("message getter failed");
      },
    });

    expect(() => privateReleaseOffer(revocable.proxy as never)).toThrow("PRIVATE_RELEASE_OFFER");

    for (const hostile of [revocable.proxy, throwingMessageError, new TypeError("boom")]) {
      const throwingRecord = Object.defineProperty({ ...record }, "approval", {
        enumerable: true,
        get() {
          throw hostile;
        },
      });
      expect(() => privateReleaseOffer(throwingRecord as never)).toThrow("PRIVATE_RELEASE_OFFER");

      const throwingSource = Object.defineProperty({ ...record.source }, "owner_id", {
        enumerable: true,
        get() {
          throw hostile;
        },
      });
      expect(() => privateReleaseOffer({ ...record, source: throwingSource } as never)).toThrow(
        "PRIVATE_RELEASE_OFFER",
      );
    }

    let approvalReads = 0;
    let pinReads = 0;
    let sourceReads = 0;
    const singleReadRecord = {
      selection_id: record.selection_id,
      approval_sha256: record.approval_sha256,
      record_sha256: record.record_sha256,
      get approval() {
        approvalReads++;
        if (approvalReads > 1) throw new Error("approval read twice");
        return record.approval;
      },
      get source_pin() {
        pinReads++;
        if (pinReads > 1) throw new Error("source_pin read twice");
        return record.source_pin;
      },
      get source() {
        sourceReads++;
        if (sourceReads > 1) throw new Error("source read twice");
        return record.source;
      },
    };
    const offer = privateReleaseOffer(singleReadRecord as never);
    expect(offer.selection_id).toBe(record.selection_id);
    expect(approvalReads).toBe(1);
    expect(pinReads).toBe(1);
    expect(sourceReads).toBe(1);
  });

  it("normalizes revoked proxy offers/addresses and non-hashable permits on PrivateResearchDestination", () => {
    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    try {
      const dest = new PrivateResearchDestination(sql, hash, makePorts(), () => 1_000);
      const { record, text } = makeValidRecord();
      const offer = privateReleaseOffer(record);
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();

      expect(() => dest.accept(revocable.proxy as never, "owner-b")).toThrow("PRIVATE_RELEASE_OFFER");
      expect(() => dest.purge(revocable.proxy as never, "owner-b")).toThrow("PRIVATE_RELEASE_DENIED");

      dest.accept(offer, "owner-b");
      dest.permit(offer, "svc");

      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const throwingPermit = Object.defineProperty({}, "permit_sha256", {
        enumerable: true,
        get() {
          throw new TypeError("permit getter failed");
        },
      });

      for (const badPermit of [revocable.proxy, circular, { n: 1n }, throwingPermit]) {
        expect(() => dest.receive(offer, badPermit as never, text, "svc")).toThrow(
          "PRIVATE_RELEASE_PERMIT",
        );
      }
    } finally {
      db.close();
    }
  });
});
