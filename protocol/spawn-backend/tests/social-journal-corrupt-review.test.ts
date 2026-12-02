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

describe("SocialJournal stored review rows", () => {
  for (const body of ["{not valid json", "null", "[]", "7"]) {
    it(`reports a stored review body of ${body} as SOCIAL_REVIEW_INTEGRITY_FAILED`, () => {
      const { sql, journal: j } = journal();
      j.create(review);
      j.approve(SCOPE, review.id, review.request_hash);
      j.link(SCOPE, review.id, "post-1");
      sql.exec("UPDATE social_publish_reviews SET body=? WHERE id=?", body, review.id);

      integrityFailure(() => j.get(SCOPE, review.id));
      integrityFailure(() => j.post(SCOPE, "post-1"));
      integrityFailure(() => j.approve(SCOPE, review.id, review.request_hash));
      integrityFailure(() => j.link(SCOPE, review.id, "post-1"));
      integrityFailure(() => j.beginObservation(SCOPE, review.id));
    });
  }

  it("still reads a sound row and reports a missing one as absent", () => {
    const { journal: j } = journal();
    j.create(review);
    expect(j.get(SCOPE, review.id)).toEqual(review);
    expect(j.get(SCOPE, "rev-missing")).toBeNull();
    expect(j.post(SCOPE, "post-missing")).toBeNull();
    expect(() => j.approve(SCOPE, "rev-missing", review.request_hash)).toThrow(
      "SOCIAL_REVIEW_NOT_FOUND",
    );
  });
});
