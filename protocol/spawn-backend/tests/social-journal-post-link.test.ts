import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { SocialJournal, type SocialReview } from "../src/social/journal";

function makeSqlite(): { sql: SqlLike; tx: <T>(fn: () => T) => T } {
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
  return { sql, tx };
}

const SCOPE = { owner_id: "owner-1", project_id: "proj-1" };
const OTHER = { owner_id: "owner-2", project_id: "proj-2" };
const SHA64 = "b".repeat(64);

// Same shape as social-journal-guards.test.ts; each review has its own export URL.
function makeReview(id: string, scope = SCOPE, media = "a".repeat(64)): SocialReview {
  const url = `https://app.example/_social/media/${media}`;
  return {
    id,
    scope,
    body: { targets: [{ account_id: "acct-1" }], media: [{ url }] },
    request_hash: `sha256:${SHA64}`,
    idempotency_key: `idem-${id}`,
    expires_at_ms: 1_000,
    export_expires_at_ms: 61_000,
    approved: false,
    preview: { url, content_sha256: SHA64 },
    artifact: { artifact_id: "art-1", content_sha256: SHA64 },
    targets: [{ account_id: "acct-1" }],
  };
}

function approved(journal: SocialJournal, review: SocialReview) {
  journal.create(review);
  journal.approve(review.scope, review.id, review.request_hash);
}

describe("SocialJournal.link keeps one review per publisher post", () => {
  it("refuses to link a post ID that another review in the scope already holds", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    approved(journal, makeReview("rev-a", SCOPE, "a".repeat(64)));
    approved(journal, makeReview("rev-b", SCOPE, "c".repeat(64)));
    journal.link(SCOPE, "rev-a", "post-1");

    expect(() => journal.link(SCOPE, "rev-b", "post-1")).toThrowError(
      expect.objectContaining({ code: "SOCIAL_REVIEW_CONFLICT", status: 409 }),
    );
    expect(journal.get(SCOPE, "rev-b")?.post_id).toBeUndefined();
    expect(journal.post(SCOPE, "post-1")?.id).toBe("rev-a");

    // The holder can still replay its own link, and the other review can take a new post.
    journal.link(SCOPE, "rev-a", "post-1");
    journal.link(SCOPE, "rev-b", "post-2");
    expect(journal.post(SCOPE, "post-2")?.id).toBe("rev-b");
  });

  it("does not compare post IDs across owner/project scopes", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    approved(journal, makeReview("rev-a", SCOPE));
    approved(journal, makeReview("rev-x", OTHER));
    journal.link(SCOPE, "rev-a", "post-1");
    journal.link(OTHER, "rev-x", "post-1");
    expect(journal.post(SCOPE, "post-1")?.id).toBe("rev-a");
    expect(journal.post(OTHER, "post-1")?.id).toBe("rev-x");
  });
});
