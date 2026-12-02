import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import {
  SocialExportCleanup,
  SocialExportLedger,
  socialExportKey,
} from "../src/social/export-cleanup";
import { SocialJournal } from "../src/social/journal";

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

describe("social export cleanup clock, origin, and receipt guards", () => {
  it("rejects empty, non-HTTPS, and path-prefixed origins in socialExportKey", async () => {
    const validUrl = `https://app.example/_social/media/${HEX64}`;
    const validKey = await socialExportKey(validUrl, "https://app.example");
    expect(validKey).toMatch(/^social-exports\/v1\/[a-f0-9]{64}$/);

    // Empty origin must never match bare relative paths.
    expect(await socialExportKey(`/_social/media/${HEX64}`, "")).toBeNull();
    // Plain http or origin with path/userinfo must never derive an export key.
    expect(
      await socialExportKey(`http://app.example/_social/media/${HEX64}`, "http://app.example"),
    ).toBeNull();
    expect(
      await socialExportKey(
        `https://app.example/prefix/_social/media/${HEX64}`,
        "https://app.example/prefix",
      ),
    ).toBeNull();
  });

  it("rejects empty or non-string receipt.url in SocialExportLedger.register", () => {
    const { sql, tx } = makeSqlite();
    const ledger = new SocialExportLedger(sql, tx);
    const key = `social-exports/v1/${HEX64}`;

    expect(() =>
      ledger.register({
        key,
        url: "",
        scope: SCOPE,
        artifact_id: "art-1",
        content_sha256: SHA64,
        expires_at_ms: 1_700_000_000_000,
      }),
    ).toThrow("SOCIAL_EXPORT_RECEIPT_INVALID");

    expect(() =>
      ledger.register({
        key,
        url: null as unknown as string,
        scope: SCOPE,
        artifact_id: "art-1",
        content_sha256: SHA64,
        expires_at_ms: 1_700_000_000_000,
      }),
    ).toThrow("SOCIAL_EXPORT_RECEIPT_INVALID");
  });

  it("never deletes an unexpired export when clock returns NaN or an out-of-range timestamp", async () => {
    const { sql, tx } = makeSqlite();
    const journal = new SocialJournal(sql, tx, () => 1_700_000_000_000);
    const url = `https://app.example/_social/media/${HEX64}`;
    const key = (await socialExportKey(url, "https://app.example"))!;
    const futureExpiry = 1_800_000_000_000;

    journal.exports.register({
      key,
      url,
      scope: SCOPE,
      artifact_id: "art-1",
      content_sha256: SHA64,
      expires_at_ms: futureExpiry,
    });
    // Force next_check_at_ms low so the row is returned by due(), while expires_at_ms is still far in the future.
    sql.exec("UPDATE social_export_receipts SET next_check_at_ms = 1 WHERE key = ?", key);

    let deletedKeys: string[] = [];
    const shaBytes = Uint8Array.from(
      SHA64.match(/.{2}/g)!.map((h) => Number.parseInt(h, 16)),
    ).buffer;

    const cleanup = new SocialExportCleanup({
      scope: SCOPE,
      origin: "https://app.example",
      journal,
      bucket: {
        async head(k) {
          return {
            key: k,
            size: 128,
            checksums: { sha256: shaBytes },
            customMetadata: {
              schema: "spawn-social-export-v1",
              owner_id: SCOPE.owner_id,
              project_id: SCOPE.project_id,
              artifact_id: "art-1",
              content_sha256: SHA64,
              expires_at_ms: String(futureExpiry),
              size_bytes: "128",
            },
          } as unknown as R2Object;
        },
        async delete(k) {
          deletedKeys.push(String(k));
        },
      },
      now: () => Number.NaN,
    });

    await expect(cleanup.run()).rejects.toThrow("SOCIAL_EXPORT_CLOCK_INVALID");
    expect(deletedKeys).toEqual([]);
  });
});
