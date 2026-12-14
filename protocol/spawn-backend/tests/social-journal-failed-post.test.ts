import { createHash } from "node:crypto";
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
const HEX64 = "a".repeat(64);
const SHA64 = "b".repeat(64);
const MEDIA = `https://app.example/_social/media/${HEX64}`;
const EXPORT_EXPIRES = 1_700_000_060_000;
const TARGETS = [
  { id: "t-1", account_id: "acct-1", platform: "x" },
  { id: "t-2", account_id: "acct-2", platform: "instagram" },
] as const;

function referenceState(
  status: string,
  targetStatuses: [string, string],
  remoteIds: [string | undefined, string | undefined] = [undefined, undefined],
): string {
  const { sql, tx } = makeSqlite();
  // Past the export lease: only a finished post may release the export.
  const journal = new SocialJournal(sql, tx, () => EXPORT_EXPIRES + 1_000);
  const targets = TARGETS.map(({ account_id }) => ({ account_id }));
  const review: SocialReview = {
    id: "rev-1",
    scope: SCOPE,
    body: { targets, media: [{ url: MEDIA }] },
    request_hash: `sha256:${SHA64}`,
    idempotency_key: "idem-1",
    expires_at_ms: EXPORT_EXPIRES + 1_000_000,
    export_expires_at_ms: EXPORT_EXPIRES,
    approved: false,
    preview: {
      url: MEDIA,
      content_sha256: SHA64,
      expires_at: new Date(EXPORT_EXPIRES).toISOString(),
    },
    artifact: { artifact_id: "art-1", content_sha256: SHA64 },
    targets,
  };
  journal.create(review);
  journal.approve(SCOPE, review.id, review.request_hash);
  journal.link(SCOPE, review.id, "post-1");
  const revision = journal.beginObservation(SCOPE, review.id);
  journal.observe(SCOPE, review.id, revision, {
    id: "post-1",
    status,
    version: 1,
    publish_at: new Date(0).toISOString(),
    targets: TARGETS.map((target, index) => ({
      ...target,
      status: targetStatuses[index],
      ...(remoteIds[index] === undefined
        ? {}
        : { remote_id: remoteIds[index] }),
    })),
  });
  return journal.referenceState({
    owner_id: SCOPE.owner_id,
    project_id: SCOPE.project_id,
    key: `social-exports/v1/${createHash("sha256").update(HEX64).digest("hex")}`,
    etag: "etag-1",
    expires_at_ms: EXPORT_EXPIRES,
    artifact_id: "art-1",
    content_sha256: SHA64,
  });
}

describe("SocialJournal failed post export retention", () => {
  // Export cleanup retains a failed target's export because the publisher
  // can still retry it (finished() in export-cleanup.ts). The journal's
  // cleanup decision must agree, or referenceState releases the media the
  // retry still needs once the export lease expires.
  it("retains the export of a fully failed post", () => {
    expect(referenceState("failed", ["failed", "failed"])).toBe("unknown");
  });

  it("retains the export of a partially published post", () => {
    expect(
      referenceState("partially_published", ["published", "failed"]),
    ).toBe("unknown");
  });

  it("still releases the export of a published or cancelled post", () => {
    // finished() in export-cleanup.ts only releases a published post
    // when every target carries a visible remote_id; the control must
    // carry that evidence too, or it locks in a release cleanup refuses.
    expect(
      referenceState(
        "published",
        ["published", "published"],
        ["remote-1", "remote-2"],
      ),
    ).toBe("inactive");
    // A fully cancelled post needs no publication evidence.
    expect(referenceState("cancelled", ["cancelled", "cancelled"])).toBe(
      "inactive",
    );
  });

  it("retains the export of a published post without remote IDs", () => {
    // Status alone does not confirm publication: until every published
    // target shows a visible remote_id, the export stays retained,
    // exactly as SocialExportCleanup already holds it.
    expect(referenceState("published", ["published", "published"])).toBe(
      "unknown",
    );
    expect(
      referenceState(
        "published",
        ["published", "published"],
        ["remote-1", undefined],
      ),
    ).toBe("unknown");
    expect(
      referenceState(
        "published",
        ["published", "published"],
        ["remote-1", "  "],
      ),
    ).toBe("unknown");
  });
});
