import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { SocialJournal, type SocialReview } from "../src/social/journal";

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
const MEDIA = `https://app.example/_social/media/${HEX64}`;

// Two distinct accounts on the SAME platform: the review contract allows
// 1-3 targets with distinct account_ids and never requires distinct
// platforms. (TikTok here; the same shape fails on any repeated platform.)
const TARGETS = [
  { id: "t-1", account_id: "acct-1", platform: "tiktok" },
  { id: "t-2", account_id: "acct-2", platform: "tiktok" },
] as const;

function makeReview(): SocialReview {
  const targets = TARGETS.map(({ account_id }) => ({ account_id }));
  return {
    id: "rev-1",
    scope: SCOPE,
    body: { targets, media: [{ url: MEDIA }] },
    request_hash: `sha256:${SHA64}`,
    idempotency_key: "idem-1",
    expires_at_ms: 1_700_000_000_000,
    export_expires_at_ms: 1_700_000_060_000,
    approved: false,
    preview: { url: MEDIA, content_sha256: SHA64 },
    artifact: { artifact_id: "art-1", content_sha256: SHA64 },
    targets,
  };
}

function observePost(
  journal: SocialJournal,
  review: SocialReview,
  status: string,
  targetStatuses: [string, string],
) {
  const revision = journal.beginObservation(SCOPE, review.id);
  journal.observe(SCOPE, review.id, revision, {
    id: "post-1",
    status,
    version: 1,
    publish_at: new Date(0).toISOString(),
    targets: TARGETS.map((target, index) => ({
      ...target,
      status: targetStatuses[index],
      // A published post is terminal only with visible remote_id
      // evidence on every target (finished() in export-cleanup.ts);
      // this test is about same-platform accounts, so carry it.
      remote_id: `remote-${target.id}`,
    })),
  });
}

function readObservation(sql: SqlLike, reviewId: string) {
  const [row] = sql.exec<{ body: string }>(
    "SELECT body FROM social_publish_observations WHERE review_id = ?",
    reviewId,
  );
  return JSON.parse(row.body) as {
    state: string;
    version: number | null;
    status: string | null;
  };
}

describe("SocialJournal observes a post published to two accounts on one platform", () => {
  it("records a fully published two-account TikTok post as terminal", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    const review = makeReview();
    journal.create(review);
    journal.approve(SCOPE, review.id, review.request_hash);
    journal.link(SCOPE, review.id, "post-1");
    observePost(journal, review, "published", ["published", "published"]);
    const observation = readObservation(sql, review.id);
    expect(observation.state).toBe("terminal");
    expect(observation.version).toBe(1);
    expect(observation.status).toBe("published");
  });

  it("records a partially published two-account TikTok post as active, not unknown", () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 500);
    const review = makeReview();
    journal.create(review);
    journal.approve(SCOPE, review.id, review.request_hash);
    journal.link(SCOPE, review.id, "post-1");
    observePost(journal, review, "publishing", ["published", "publishing"]);
    const observation = readObservation(sql, review.id);
    expect(observation.state).toBe("active");
    expect(observation.version).toBe(1);
  });
});
