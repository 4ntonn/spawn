import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import {
  SocialJournal,
  SocialJournalError,
  type SocialReview,
} from "../src/social/journal";

const SCOPE = { owner_id: "owner-1", project_id: "proj-1" };
const HEX64 = "a".repeat(64);
const SHA64 = "b".repeat(64);

function createJournal(now = 500) {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      if (query.trimStart().toUpperCase().startsWith("SELECT"))
        return stmt.all(...(params as never[])) as T[];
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
  return { sql, journal: new SocialJournal(sql, tx, () => now) };
}

const baseReview: SocialReview = {
  id: "rev-1",
  scope: SCOPE,
  body: {
    targets: [{ account_id: "acct-1" }],
    media: [{ url: `https://app.example/_social/media/${HEX64}` }],
  },
  request_hash: `sha256:${SHA64}`,
  idempotency_key: "idem-1",
  expires_at_ms: 1_000,
  export_expires_at_ms: 61_000,
  approved: false,
  preview: {
    url: `https://app.example/_social/media/${HEX64}`,
    content_sha256: SHA64,
  },
  artifact: { artifact_id: "art-1", content_sha256: SHA64 },
  targets: [{ account_id: "acct-1" }],
};

describe("SocialJournal corrupt review guards in approve and observe", () => {
  it("refuses corrupt expires_at_ms or non-boolean approved in approve() with SOCIAL_REVIEW_INTEGRITY_FAILED (503)", () => {
    const corruptPayloads = [
      { ...baseReview, expires_at_ms: undefined },
      { ...baseReview, expires_at_ms: "1000" },
      { ...baseReview, expires_at_ms: 0 },
      { ...baseReview, expires_at_ms: 9e15 },
      { ...baseReview, approved: "yes" },
      { ...baseReview, approved: 1 },
      { ...baseReview, approved: null },
    ];

    for (const payload of corruptPayloads) {
      const { sql, journal } = createJournal(500);
      journal.create(baseReview);
      sql.exec(
        "UPDATE social_publish_reviews SET body=? WHERE id=?",
        JSON.stringify(payload),
        baseReview.id,
      );

      let thrown: unknown;
      try {
        journal.approve(SCOPE, baseReview.id, baseReview.request_hash);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(SocialJournalError);
      expect(thrown).toMatchObject({
        code: "SOCIAL_REVIEW_INTEGRITY_FAILED",
        status: 503,
      });
    }
  });

  it("keeps observation unknown instead of throwing TypeError when stored review.body or target entries are null", () => {
    const post = {
      id: "post-1",
      version: 1,
      status: "queued",
      publish_at: "2026-12-01T00:00:00Z",
      targets: [
        {
          id: "t-1",
          account_id: "acct-1",
          platform: "x" as const,
          status: "queued",
        },
      ],
    };

    for (const mutate of [
      (r: Record<string, unknown>) => ({ ...r, body: null }),
      (r: Record<string, unknown>) => ({ ...r, targets: [null] }),
    ]) {
      const { sql, journal } = createJournal(500);
      journal.create(baseReview);
      journal.approve(SCOPE, baseReview.id, baseReview.request_hash);
      journal.link(SCOPE, baseReview.id, "post-1");
      const rev = journal.beginObservation(SCOPE, baseReview.id);
      const current = journal.get(SCOPE, baseReview.id)!;
      sql.exec(
        "UPDATE social_publish_reviews SET body=? WHERE id=?",
        JSON.stringify(mutate(current as unknown as Record<string, unknown>)),
        baseReview.id,
      );

      expect(() =>
        journal.observe(SCOPE, baseReview.id, rev, post),
      ).not.toThrow();
      const storedObs = Array.from(
        sql.exec<{ body: string }>(
          "SELECT body FROM social_publish_observations WHERE review_id=?",
          baseReview.id,
        ),
      );
      expect(JSON.parse(storedObs[0].body).state).toBe("unknown");
    }
  });

  it("still approves valid unexpired reviews and rejects expired ones", () => {
    const { journal } = createJournal(500);
    journal.create(baseReview);
    const approved = journal.approve(
      SCOPE,
      baseReview.id,
      baseReview.request_hash,
    );
    expect(approved.approved).toBe(true);

    const { journal: late } = createJournal(1_000);
    late.create(baseReview);
    expect(() =>
      late.approve(SCOPE, baseReview.id, baseReview.request_hash),
    ).toThrow("SOCIAL_REVIEW_EXPIRED");
  });
});
