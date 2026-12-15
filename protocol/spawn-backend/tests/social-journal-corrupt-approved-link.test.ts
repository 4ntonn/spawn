import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import {
  SocialJournal,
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

function corruptApproved(approved: unknown) {
  const { sql, journal } = createJournal();
  journal.create(baseReview);
  sql.exec(
    "UPDATE social_publish_reviews SET body=? WHERE id=?",
    JSON.stringify({ ...baseReview, approved }),
    baseReview.id,
  );
  return { sql, journal };
}

describe("SocialJournal non-boolean approved outside approve()", () => {
  it("does not link a post to a review whose approved flag is corrupt", () => {
    for (const approved of ["yes", 1]) {
      const { journal } = corruptApproved(approved);
      expect(() => journal.link(SCOPE, baseReview.id, "post-1")).toThrow(
        "SOCIAL_REVIEW_CONFLICT",
      );
      expect(journal.get(SCOPE, baseReview.id)?.post_id).toBeUndefined();
      expect(journal.post(SCOPE, "post-1")).toBeNull();
    }
  });

  it("does not begin observation for a review whose approved flag is corrupt", () => {
    for (const approved of ["yes", 1]) {
      const { sql, journal } = corruptApproved(approved);
      expect(() => journal.beginObservation(SCOPE, baseReview.id)).toThrow(
        "SOCIAL_REVIEW_NOT_FOUND",
      );
      const observations = sql.exec(
        "SELECT body FROM social_publish_observations WHERE review_id=?",
        baseReview.id,
      );
      expect(Array.from(observations)).toHaveLength(0);
    }
  });

  it("still links and observes a genuinely approved review", () => {
    const { journal } = createJournal();
    journal.create(baseReview);
    journal.approve(SCOPE, baseReview.id, baseReview.request_hash);
    journal.link(SCOPE, baseReview.id, "post-1");
    expect(journal.get(SCOPE, baseReview.id)?.post_id).toBe("post-1");
    expect(journal.beginObservation(SCOPE, baseReview.id)).toBe(1);
  });
});
