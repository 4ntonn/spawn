import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import {
  SocialJournal,
  SocialJournalError,
  type SocialReview,
} from "../src/social/journal";

function makeSqlite(): { sql: SqlLike; tx: <T>(fn: () => T) => T } {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      const upper = query.trimStart().toUpperCase();
      if (upper.startsWith("SELECT")) {
        return stmt.all(...(params as never[])) as T[];
      }
      stmt.run(...(params as never[]));
      return [] as T[];
    },
  };
  const tx = <T>(fn: () => T): T => {
    db.exec("BEGIN");
    try {
      const res = fn();
      db.exec("COMMIT");
      return res;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  };
  return { sql, tx };
}

const SCOPE = { owner_id: "owner-1", project_id: "proj-1" };
const HEX64 = "a".repeat(64);
const SHA64 = "b".repeat(64);

function makeReview(id = "rev-1", expiresAt = 1_700_000_000_000): SocialReview {
  return {
    id,
    scope: SCOPE,
    body: { targets: [{ account_id: "acct-1" }], media: [{ url: `https://app.example/_social/media/${HEX64}` }] },
    request_hash: `sha256:${SHA64}`,
    idempotency_key: "idem-1",
    expires_at_ms: expiresAt,
    export_expires_at_ms: expiresAt + 60_000,
    approved: false,
    preview: { url: `https://app.example/_social/media/${HEX64}`, content_sha256: SHA64 },
    artifact: { artifact_id: "art-1", content_sha256: SHA64 },
    targets: [{ account_id: "acct-1" }],
  };
}

describe("SocialJournal clock, postId, and observation JSON guards", () => {
  it("refuses approve() when clock returns NaN or an out-of-range timestamp instead of bypassing expiry", () => {
    const { sql, tx } = makeSqlite();
    let clock = Number.NaN;
    const journal = new SocialJournal(sql, tx, () => clock);
    const review = makeReview("rev-expired", 1_000);
    journal.create(review);

    for (const badNow of [Number.NaN, 0, -1, 8.65e15, 1.5]) {
      clock = badNow;
      expect(() => journal.approve(SCOPE, review.id, review.request_hash)).toThrow(
        SocialJournalError,
      );
      expect(journal.get(SCOPE, review.id)?.approved).toBe(false);
    }
  });

  it("refuses empty or malformed postId in link() so an empty link cannot be silently overwritten", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    const review = makeReview("rev-link", 1_000);
    journal.create(review);
    journal.approve(SCOPE, review.id, review.request_hash);

    for (const badPostId of ["", "   ", "../admin", null as unknown as string]) {
      expect(() => journal.link(SCOPE, review.id, badPostId)).toThrow(
        SocialJournalError,
      );
    }
    expect(journal.get(SCOPE, review.id)?.post_id).toBeUndefined();

    // Legitimate postId still links idempotently and rejects conflicting second postId.
    journal.link(SCOPE, review.id, "post-1");
    journal.link(SCOPE, review.id, "post-1");
    expect(() => journal.link(SCOPE, review.id, "post-2")).toThrow("SOCIAL_REVIEW_CONFLICT");
  });

  it("maps corrupt stored observation JSON to SocialJournalError(503) instead of raw SyntaxError", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    const review = makeReview("rev-obs", 1_000);
    journal.create(review);
    journal.approve(SCOPE, review.id, review.request_hash);
    journal.beginObservation(SCOPE, review.id);

    sql.exec(
      "UPDATE social_publish_observations SET body = '{corrupt' WHERE review_id = ?",
      review.id,
    );

    try {
      journal.beginObservation(SCOPE, review.id);
      expect.unreachable("expected SocialJournalError");
    } catch (err) {
      expect(err).toBeInstanceOf(SocialJournalError);
      expect((err as SocialJournalError).code).toBe("SOCIAL_OBSERVATION_INTEGRITY_FAILED");
      expect((err as SocialJournalError).status).toBe(503);
    }
  });

  it("fails closed with unknown for getter, extra-field, and hidden-key pointers in referenceState()", () => {
    const { sql, tx } = makeSqlite();
    const nowMs = 1_700_000_100_000;
    const journal = new SocialJournal(sql, tx, () => nowMs);
    const base = {
      owner_id: SCOPE.owner_id,
      project_id: SCOPE.project_id,
      key: `social-exports/v1/${HEX64}`,
      etag: "etag-1",
      expires_at_ms: nowMs - 1_000,
      artifact_id: "art-1",
      content_sha256: SHA64,
    };

    // Valid expired pointer with no referencing reviews returns inactive.
    expect(journal.referenceState(base)).toBe("inactive");

    let ownerReads = 0;
    const toctouPointer = {
      ...base,
      get owner_id() {
        ownerReads += 1;
        return ownerReads === 1 ? SCOPE.owner_id : "owner-other";
      },
    };
    const throwingPointer = {
      ...base,
      get key() {
        throw new Error("getter_boom");
      },
    };
    const hiddenPointer = { ...base };
    Object.defineProperty(hiddenPointer, "hidden", {
      value: "x",
      enumerable: false,
    });

    for (const candidate of [
      toctouPointer,
      throwingPointer,
      { ...base, extra: "smuggled" },
      { ...base, [Symbol("k")]: "smuggled" },
      hiddenPointer,
    ]) {
      expect(
        journal.referenceState(candidate as unknown as typeof base),
      ).toBe("unknown");
    }
    expect(ownerReads).toBe(0);
  });

  it("fails closed on throwing or non-callable clocks in approve() and referenceState()", () => {
    const pointer = {
      owner_id: SCOPE.owner_id,
      project_id: SCOPE.project_id,
      key: `social-exports/v1/${HEX64}`,
      etag: "etag-1",
      artifact_id: "art-1",
      content_sha256: SHA64,
      expires_at_ms: 1_700_000_000_000,
    };

    for (const badClock of [
      () => {
        throw new Error("clock unavailable");
      },
      "not-a-function" as unknown as () => number,
    ]) {
      const { sql, tx } = makeSqlite();
      const journal = new SocialJournal(sql, tx, badClock);
      const review = makeReview("rev-clock-err", 1_700_000_000_000);
      journal.create(review);

      try {
        journal.approve(SCOPE, review.id, review.request_hash);
        expect.unreachable("expected SocialJournalError");
      } catch (err) {
        expect(err).toBeInstanceOf(SocialJournalError);
        expect((err as SocialJournalError).code).toBe("SOCIAL_CLOCK_INVALID");
        expect((err as SocialJournalError).status).toBe(500);
      }
      expect(journal.get(SCOPE, review.id)?.approved).toBe(false);
      expect(journal.referenceState(pointer)).toBe("unknown");
    }
  });

  it("replays an already approved review without a new clock-dependent approval", () => {
    const { sql, tx } = makeSqlite();
    let unavailable = false;
    let readings = 0;
    const journal = new SocialJournal(sql, tx, () => {
      readings++;
      if (unavailable) throw new Error("clock unavailable");
      return 500;
    });
    const review = makeReview("retained-approved", 1000);
    journal.create(review);
    const approved = journal.approve(SCOPE, review.id, review.request_hash);
    unavailable = true;
    expect(journal.approve(SCOPE, review.id, review.request_hash)).toEqual(approved);
    expect(readings).toBe(1);
    expect(() => journal.approve(SCOPE, review.id, `sha256:${"c".repeat(64)}`)).toThrow("SOCIAL_REVIEW_CHANGED");
    expect(readings).toBe(1);
  });
});
