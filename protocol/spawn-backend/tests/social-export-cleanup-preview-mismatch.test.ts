import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { SocialExportCleanup, socialExportKey } from "../src/social/export-cleanup";
import { SocialJournal } from "../src/social/journal";

function makeSqlite() {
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
    try { const r = fn(); db.exec("COMMIT"); return r; }
    catch (e) { db.exec("ROLLBACK"); throw e; }
  };
  return { sql, tx };
}

const SCOPE = { owner_id: "owner-1", project_id: "proj-1" };
const ORIGIN = "https://app.example";
const TOKEN = "a".repeat(64);
const SHA = "b".repeat(64);
const OTHER_SHA = "c".repeat(64);
const T0 = 1_700_000_000_000;
const EXPORT_EXPIRES = T0 + 60_000;

// An unapproved review whose own expiry and the export expiry have both
// passed: cleanup may delete only when the stored preview still describes
// the same export the receipt names.
async function sweep(preview: Record<string, unknown>) {
  const { sql, tx } = makeSqlite();
  const journal = new SocialJournal(sql, tx, () => T0);
  const url = `${ORIGIN}/_social/media/${TOKEN}`;
  const key = (await socialExportKey(url, ORIGIN))!;
  journal.exports.register({ key, url, scope: SCOPE, artifact_id: "art-1", content_sha256: SHA, expires_at_ms: EXPORT_EXPIRES });
  journal.exports.confirm(key, SCOPE);
  journal.create({
    id: "rev-1", scope: SCOPE,
    body: { media: [{ url }], targets: [{ account_id: "acct-1" }] },
    request_hash: "h1", idempotency_key: "k1",
    expires_at_ms: T0 + 30_000, export_expires_at_ms: EXPORT_EXPIRES,
    approved: false, preview: { url, ...preview },
    artifact: { artifact_id: "art-1", content_sha256: SHA },
    targets: [{ account_id: "acct-1" }],
  });
  const deleted: string[] = [];
  const shaBytes = Uint8Array.from(SHA.match(/.{2}/g)!.map((h) => parseInt(h, 16))).buffer;
  const cleanup = new SocialExportCleanup({
    scope: SCOPE, origin: ORIGIN, journal,
    bucket: {
      async head(k) {
        return { key: k, size: 128, checksums: { sha256: shaBytes }, customMetadata: {
          schema: "spawn-social-export-v1", owner_id: SCOPE.owner_id, project_id: SCOPE.project_id,
          artifact_id: "art-1", content_sha256: SHA, expires_at_ms: String(EXPORT_EXPIRES), size_bytes: "128",
        } } as unknown as R2Object;
      },
      async delete(k) { deleted.push(String(k)); },
    },
    now: () => EXPORT_EXPIRES + 1,
  });
  const result = await cleanup.run();
  const receipts = Array.from(sql.exec("SELECT key FROM social_export_receipts")).length;
  return { deleted: deleted.length, receipts, completed: result.completed };
}

describe("expired export whose stored preview disagrees with the receipt", () => {
  it("deletes when the preview hash and expiry match the export", async () => {
    expect(await sweep({ content_sha256: SHA, expires_at: new Date(EXPORT_EXPIRES).toISOString() }))
      .toEqual({ deleted: 1, receipts: 0, completed: 1 });
  });

  it("still deletes a legacy preview carrying neither field", async () => {
    expect(await sweep({})).toEqual({ deleted: 1, receipts: 0, completed: 1 });
  });

  // The journal's referenceState already treats both mismatches as unknown
  // (retain); cleanup must not confer deletion authority the journal denies.
  it("retains when the preview hash names different content", async () => {
    expect(await sweep({ content_sha256: OTHER_SHA, expires_at: new Date(EXPORT_EXPIRES).toISOString() }))
      .toEqual({ deleted: 0, receipts: 1, completed: 0 });
  });

  it("retains when the preview lease outlives the export expiry", async () => {
    expect(await sweep({ content_sha256: SHA, expires_at: new Date(EXPORT_EXPIRES + 3_600_000).toISOString() }))
      .toEqual({ deleted: 0, receipts: 1, completed: 0 });
  });

  it("retains when the preview expiry is unreadable", async () => {
    expect(await sweep({ content_sha256: SHA, expires_at: "not-a-date" }))
      .toEqual({ deleted: 0, receipts: 1, completed: 0 });
  });
});
