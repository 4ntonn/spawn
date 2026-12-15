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

// Same shape as social-journal-post-link.test.ts.
function makeReview(id: string, scope = SCOPE): SocialReview {
  const url = `https://app.example/_social/media/${"a".repeat(64)}`;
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

describe("SocialJournal.create replays after an uncertain result", () => {
  it("accepts an identical retry instead of a raw UNIQUE failure", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    journal.create(makeReview("rev-a"));
    // The first create committed but its response was lost; the host retries
    // the identical review, as approve/link replays already allow.
    journal.create(makeReview("rev-a"));
    expect(journal.get(SCOPE, "rev-a")?.id).toBe("rev-a");
  });

  it("a retry after approval does not reset the stored review", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    const review = makeReview("rev-a");
    journal.create(review);
    journal.approve(SCOPE, "rev-a", review.request_hash);
    journal.link(SCOPE, "rev-a", "post-1");
    journal.create(makeReview("rev-a"));
    const stored = journal.get(SCOPE, "rev-a");
    expect(stored?.approved).toBe(true);
    expect(stored?.post_id).toBe("post-1");
  });

  it("refuses the same id carrying a different request as a coded conflict", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    journal.create(makeReview("rev-a"));
    const changed = makeReview("rev-a");
    changed.request_hash = `sha256:${"c".repeat(64)}`;
    expect(() => journal.create(changed)).toThrowError(
      expect.objectContaining({ code: "SOCIAL_REVIEW_CONFLICT", status: 409 }),
    );
    const otherScope = makeReview("rev-a", OTHER);
    expect(() => journal.create(otherScope)).toThrowError(
      expect.objectContaining({ code: "SOCIAL_REVIEW_CONFLICT", status: 409 }),
    );
    expect(journal.get(SCOPE, "rev-a")?.request_hash).toBe(`sha256:${SHA64}`);
  });
});
