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

function journal() {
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
  return { sql, journal: new SocialJournal(sql, tx, () => 500) };
}

const review: SocialReview = {
  id: "rev-1",
  scope: SCOPE,
  body: { targets: [{ account_id: "acct-1" }], media: [{ url: `https://app.example/_social/media/${HEX64}` }] },
  request_hash: `sha256:${SHA64}`,
  idempotency_key: "idem-1",
  expires_at_ms: 1_000,
  export_expires_at_ms: 61_000,
  approved: false,
  preview: { url: `https://app.example/_social/media/${HEX64}`, content_sha256: SHA64 },
  artifact: { artifact_id: "art-1", content_sha256: SHA64 },
  targets: [{ account_id: "acct-1" }],
};

function integrityFailure(fn: () => unknown) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(SocialJournalError);
    expect(err).toMatchObject({ code: "SOCIAL_REVIEW_INTEGRITY_FAILED", status: 503 });
    return;
  }
  expect.unreachable("expected SocialJournalError");
}

function linkedJournal(mutate: (body: Record<string, unknown>) => void) {
  const { sql, journal: j } = journal();
  j.create(review);
  j.approve(SCOPE, review.id, review.request_hash);
  j.link(SCOPE, review.id, "post-1");
  const found = [...sql.exec<{ body: string }>(
    "SELECT body FROM social_publish_reviews WHERE id=?",
    review.id,
  )];
  const body = JSON.parse(found[0].body) as Record<string, unknown>;
  mutate(body);
  sql.exec(
    "UPDATE social_publish_reviews SET body=? WHERE id=?",
    JSON.stringify(body),
    review.id,
  );
  return j;
}

describe("SocialJournal stored review identity", () => {
  it("refuses a body whose id differs from the row it was read by", () => {
    const j = linkedJournal((body) => {
      body.id = "rev-other";
    });
    integrityFailure(() => j.get(SCOPE, review.id));
    integrityFailure(() => j.approve(SCOPE, review.id, review.request_hash));
    integrityFailure(() => j.link(SCOPE, review.id, "post-1"));
    integrityFailure(() => j.beginObservation(SCOPE, review.id));
  });

  it("refuses a body whose scope differs from the row it was read by", () => {
    const j = linkedJournal((body) => {
      body.scope = { owner_id: "owner-2", project_id: "proj-2" };
    });
    integrityFailure(() => j.get(SCOPE, review.id));
    integrityFailure(() => j.post(SCOPE, "post-1"));
    integrityFailure(() => j.beginObservation(SCOPE, review.id));
  });

  it("refuses a body whose post_id differs from the post it was read by", () => {
    const j = linkedJournal((body) => {
      body.post_id = "post-other";
    });
    integrityFailure(() => j.post(SCOPE, "post-1"));
    // Reading by id must bind the row's post_id column too, not only the
    // lookup key, so beginObservation cannot record the foreign post.
    integrityFailure(() => j.get(SCOPE, review.id));
    integrityFailure(() => j.beginObservation(SCOPE, review.id));
  });

  it("refuses a swapped id when read by post, and an unlinked body claiming a post", () => {
    const swapped = linkedJournal((body) => {
      body.id = "rev-other";
    });
    integrityFailure(() => swapped.post(SCOPE, "post-1"));
    const { sql, journal: j } = journal();
    j.create(review);
    const found = [...sql.exec<{ body: string }>(
      "SELECT body FROM social_publish_reviews WHERE id=?",
      review.id,
    )];
    const body = JSON.parse(found[0].body) as Record<string, unknown>;
    body.post_id = "post-claimed";
    sql.exec(
      "UPDATE social_publish_reviews SET body=? WHERE id=?",
      JSON.stringify(body),
      review.id,
    );
    integrityFailure(() => j.get(SCOPE, review.id));
  });

  it("still reads a sound linked row by id and by post", () => {
    const j = linkedJournal(() => {});
    expect(j.get(SCOPE, review.id)?.post_id).toBe("post-1");
    expect(j.post(SCOPE, "post-1")?.id).toBe(review.id);
  });
});
