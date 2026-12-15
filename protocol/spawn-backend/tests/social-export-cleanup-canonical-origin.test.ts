import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { socialExportKey } from "../src/social/export-cleanup";
import { SocialJournal } from "../src/social/journal";
import {
  ImmutableMediaExporter,
  type OwnedMediaPort,
  type SocialMediaBucket,
} from "../src/social/media-export";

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
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  return { sql, tx };
}

const SCOPE = { owner_id: "owner-1", project_id: "proj-1" };
const TOKEN = "a".repeat(64);
const SHA64 = "b".repeat(64);
const CANONICAL = "https://app.example";
// The URL the exporter issues: this.origin (URL.origin) + fetch prefix + token.
const ISSUED = `${CANONICAL}/_social/media/${TOKEN}`;
// Origin spellings ImmutableMediaExporter accepts and canonicalizes to CANONICAL.
const SPELLINGS = [
  "https://app.example/",
  "https://APP.example",
  "https://app.example:443",
  "https://app.example:443/",
];

const reader: OwnedMediaPort = {
  async read() {
    throw new Error("unused");
  },
};
const bucket = {} as SocialMediaBucket;

describe("social export cleanup origin parity with the media exporter", () => {
  it("derives the legacy key for every origin spelling the exporter accepts", async () => {
    const expected = await socialExportKey(ISSUED, CANONICAL);
    expect(expected).toMatch(/^social-exports\/v1\/[a-f0-9]{64}$/);
    for (const origin of SPELLINGS) {
      // The exporter accepts this configured origin and issues ISSUED under it.
      expect(
        () => new ImmutableMediaExporter({ reader, bucket, origin }),
      ).not.toThrow();
      expect({ origin, key: await socialExportKey(ISSUED, origin) }).toEqual({
        origin,
        key: expected,
      });
    }
  });

  it("backfills a legacy review receipt when the configured origin has a trailing slash", async () => {
    const { sql, tx } = makeSqlite();
    const nowMs = 1_700_000_000_000;
    const journal = new SocialJournal(sql, tx, () => nowMs);
    const requestHash = `sha256:${SHA64}`;
    journal.create({
      id: "rev-legacy",
      scope: SCOPE,
      body: { targets: [{ account_id: "acct-1" }], media: [{ url: ISSUED }] },
      request_hash: requestHash,
      idempotency_key: "idem-legacy",
      expires_at_ms: nowMs + 60_000,
      export_expires_at_ms: nowMs + 120_000,
      approved: false,
      preview: { url: ISSUED, content_sha256: SHA64 },
      artifact: { artifact_id: "art-1", content_sha256: SHA64 },
      targets: [{ account_id: "acct-1" }],
    });
    sql.exec("DELETE FROM social_export_receipts");

    await journal.exports.backfill(SCOPE, "https://app.example/");

    const registered = Array.from(
      sql.exec<{ key: string; review_id: string | null }>(
        "SELECT key, review_id FROM social_export_receipts",
      ),
    );
    expect(registered).toEqual([
      { key: await socialExportKey(ISSUED, CANONICAL), review_id: "rev-legacy" },
    ]);
  });

  it("retries a legacy review after a transient backfill transaction failure", async () => {
    const { sql, tx } = makeSqlite();
    const nowMs = 1_700_000_000_000;
    let failNextTransaction = false;
    const flakyTx = <T>(fn: () => T): T => {
      if (failNextTransaction) {
        failNextTransaction = false;
        throw new Error("database is locked");
      }
      return tx(fn);
    };
    const journal = new SocialJournal(sql, flakyTx, () => nowMs);
    journal.create({
      id: "rev-legacy",
      scope: SCOPE,
      body: { targets: [{ account_id: "acct-1" }], media: [{ url: ISSUED }] },
      request_hash: `sha256:${SHA64}`,
      idempotency_key: "idem-legacy",
      expires_at_ms: nowMs + 60_000,
      export_expires_at_ms: nowMs + 120_000,
      approved: false,
      preview: { url: ISSUED, content_sha256: SHA64 },
      artifact: { artifact_id: "art-1", content_sha256: SHA64 },
      targets: [{ account_id: "acct-1" }],
    });
    sql.exec("DELETE FROM social_export_receipts");

    failNextTransaction = true;
    await expect(journal.exports.backfill(SCOPE, CANONICAL)).rejects.toThrow(
      "database is locked",
    );
    await journal.exports.backfill(SCOPE, CANONICAL);

    const registered = Array.from(
      sql.exec<{ key: string; review_id: string | null }>(
        "SELECT key, review_id FROM social_export_receipts",
      ),
    );
    expect(registered).toEqual([
      { key: await socialExportKey(ISSUED, CANONICAL), review_id: "rev-legacy" },
    ]);
  });

  it("still refuses origins the exporter refuses", async () => {
    for (const origin of [
      "http://app.example",
      "https://app.example/prefix",
      "https://user@app.example",
      "https://app.example/?q=1",
      "https://app.example/#frag",
      "",
    ]) {
      expect(await socialExportKey(ISSUED, origin)).toBeNull();
    }
  });
});
