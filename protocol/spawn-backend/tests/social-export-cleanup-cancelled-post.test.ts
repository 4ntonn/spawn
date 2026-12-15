import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { SocialExportCleanup, socialExportKey } from "../src/social/export-cleanup";
import { SocialJournal } from "../src/social/journal";
import type { PublisherPost } from "../src/social/publisher-client";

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
const T0 = 1_700_000_000_000;
const EXPORT_EXPIRES = T0 + 60_000;
const REVIEW_EXPIRES = T0 + 30_000;
const HOUR = 3_600_000;
const targets = [{ account_id: "acct-x" }, { account_id: "acct-ig" }];

async function setup(post: PublisherPost) {
  const { sql, tx } = makeSqlite();
  let now = T0;
  const journal = new SocialJournal(sql, tx, () => now);
  const url = `${ORIGIN}/_social/media/${TOKEN}`;
  const key = (await socialExportKey(url, ORIGIN))!;
  // The exporter's beforeExport/afterExport hooks.
  journal.exports.register({ key, url, scope: SCOPE, artifact_id: "art-1", content_sha256: SHA, expires_at_ms: EXPORT_EXPIRES });
  journal.exports.confirm(key, SCOPE);
  journal.create({
    id: "rev-1", scope: SCOPE, body: { media: [{ url }], targets }, request_hash: "h1",
    idempotency_key: "k1", expires_at_ms: REVIEW_EXPIRES, export_expires_at_ms: EXPORT_EXPIRES,
    approved: false, preview: { url, content_sha256: SHA, expires_at: new Date(EXPORT_EXPIRES).toISOString() },
    artifact: { artifact_id: "art-1", content_sha256: SHA }, targets,
  });
  journal.approve(SCOPE, "rev-1", "h1");
  journal.link(SCOPE, "rev-1", "post_1");
  const deleted: string[] = [];
  let reads = 0;
  const shaBytes = Uint8Array.from(SHA.match(/.{2}/g)!.map((h) => parseInt(h, 16))).buffer;
  const cleanup = new SocialExportCleanup({
    scope: SCOPE, origin: ORIGIN, journal,
    bucket: {
      async head(k) {
        if (deleted.includes(String(k))) return null;
        return { key: k, size: 128, checksums: { sha256: shaBytes }, customMetadata: {
          schema: "spawn-social-export-v1", owner_id: SCOPE.owner_id, project_id: SCOPE.project_id,
          artifact_id: "art-1", content_sha256: SHA, expires_at_ms: String(EXPORT_EXPIRES), size_bytes: "128",
        } } as unknown as R2Object;
      },
      async delete(k) { deleted.push(String(k)); },
    },
    publisher: { async request<T>() { reads++; return { data: post as T, status: 200, headers: new Headers() }; } } as never,
    now: () => now,
  });
  return { cleanup, deleted, reads: () => reads, setNow: (v: number) => { now = v; }, sql };
}

// Post and target shapes from Spawn-Backrooms/social-publisher (store.PostStatus, CancelPost).
const target = (id: string, account_id: string, platform: string, status: string, extra = {}) =>
  ({ id, account_id, platform, status, ...extra }) as PublisherPost["targets"][number];
const post = (status: string, x: string, ig: string, extra: { x?: object; ig?: object } = {}): PublisherPost => ({
  id: "post_1", status, version: 3, publish_at: "",
  targets: [target("target_1", "acct-x", "x", x, extra.x), target("target_2", "acct-ig", "instagram", ig, extra.ig)],
});

async function sweep(value: PublisherPost) {
  const t = await setup(value);
  for (let i = 0; i < 3; i++) {
    t.setNow(EXPORT_EXPIRES + 1 + i * HOUR);
    await t.cleanup.run();
  }
  const receipts = Array.from(t.sql.exec("SELECT key FROM social_export_receipts")).length;
  return { deleted: t.deleted.length, receipts, reads: t.reads() };
}

describe("expired export of an approved, linked post", () => {
  it("deletes the export of a published post", async () => {
    expect(await sweep(post("published", "published", "published", { x: { remote_id: "1" }, ig: { remote_id: "2" } })))
      .toEqual({ deleted: 1, receipts: 0, reads: 1 });
  });

  it("deletes the export of a cancelled post instead of polling the publisher every hour", async () => {
    expect(await sweep(post("cancelled", "cancelled", "cancelled"))).toEqual({ deleted: 1, receipts: 0, reads: 1 });
  });

  const retained: [string, PublisherPost][] = [
    ["failed (a target can be retried)", post("failed", "failed", "failed")],
    ["queued", post("queued", "queued", "queued")],
    ["publishing", post("publishing", "running", "queued")],
    ["needs_attention", post("needs_attention", "needs_attention", "cancelled")],
    ["partially published with one cancelled target",
      post("partially_published", "published", "cancelled", { x: { remote_id: "1" } })],
    ["cancelled status with a target still queued", post("cancelled", "cancelled", "queued")],
    ["an unknown status", post("archived", "cancelled", "cancelled")],
    // The journal's qualifiedPost() refuses a post whose targets carry no
    // distinct identity or an unknown platform; such a malformed publisher
    // reply must not confer deletion authority here either.
    ["published with both targets carrying one target id", {
      id: "post_1", status: "published", version: 3, publish_at: "",
      targets: [
        target("target_1", "acct-x", "x", "published", { remote_id: "1" }),
        target("target_1", "acct-ig", "instagram", "published", { remote_id: "2" }),
      ],
    }],
    ["published with a target carrying no id", {
      id: "post_1", status: "published", version: 3, publish_at: "",
      targets: [
        target("target_1", "acct-x", "x", "published", { remote_id: "1" }),
        { account_id: "acct-ig", platform: "instagram", status: "published", remote_id: "2" } as never,
      ],
    }],
    ["published with a target on an unknown platform", {
      id: "post_1", status: "published", version: 3, publish_at: "",
      targets: [
        target("target_1", "acct-x", "myspace", "published", { remote_id: "1" }),
        target("target_2", "acct-ig", "instagram", "published", { remote_id: "2" }),
      ],
    }],
    ["cancelled with both targets carrying one target id", {
      id: "post_1", status: "cancelled", version: 3, publish_at: "",
      targets: [
        target("target_1", "acct-x", "x", "cancelled"),
        target("target_1", "acct-ig", "instagram", "cancelled"),
      ],
    }],
  ];
  // A blank-rendering-only remote_id names no published post a reader can
  // see, so it is not evidence the publisher is finished with the export.
  for (const blankOnly of ["\u2800", "\u200B", "\u115F", "\u0085"])
    it("keeps the export of a published post whose remote_id is blank-rendering-only " + JSON.stringify(blankOnly), async () => {
      expect(await sweep(post("published", "published", "published", { x: { remote_id: blankOnly }, ig: { remote_id: "2" } })))
        .toEqual({ deleted: 0, receipts: 1, reads: 3 });
    });

  for (const [name, value] of retained)
    it("keeps the export of a post that is " + name, async () => {
      expect(await sweep(value)).toEqual({ deleted: 0, receipts: 1, reads: 3 });
    });
});
