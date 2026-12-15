import { hasVisibleContent } from "../../../src/features/models/providerDisplaySchema";
import { rows, type SqlLike } from "../common";
import type { SocialJournal, SocialReview } from "./journal";
import type {
  PublisherClient,
  PublisherPost,
  SocialScope,
} from "./publisher-client";

const BATCH = 32;
const RECHECK_MS = 3600000;
const KEY = /^social-exports\/v1\/[a-f0-9]{64}$/;
const HASH = /^[a-f0-9]{64}$/;
const identity = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const hex = (value: unknown) =>
  typeof value === "string" ? value.replace(/^sha256:/, "") : "";

const validClock = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value <= 8.64e15;

function snapshotDataFields<K extends string>(
  value: unknown,
  keys: readonly K[],
): Record<K, unknown> | null {
  try {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      Reflect.ownKeys(value).length !== keys.length
    )
      return null;
    const out = Object.create(null) as Record<K, unknown>;
    for (const key of keys) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc?.enumerable || !("value" in desc)) return null;
      out[key] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}

function snapshotExportReceipt(value: unknown): SocialExportReceipt | null {
  const fields = snapshotDataFields(value, [
    "key",
    "url",
    "scope",
    "artifact_id",
    "content_sha256",
    "expires_at_ms",
  ]);
  if (!fields) return null;
  const scope = snapshotDataFields(fields.scope, ["owner_id", "project_id"]);
  if (
    !scope ||
    typeof fields.key !== "string" ||
    !KEY.test(fields.key) ||
    typeof fields.url !== "string" ||
    fields.url.length === 0 ||
    fields.url.length > 1024 ||
    !identity(scope.owner_id) ||
    !identity(scope.project_id) ||
    !identity(fields.artifact_id) ||
    typeof fields.content_sha256 !== "string" ||
    !HASH.test(fields.content_sha256) ||
    !validClock(fields.expires_at_ms)
  )
    return null;
  return {
    key: fields.key,
    url: fields.url,
    scope: { owner_id: scope.owner_id, project_id: scope.project_id },
    artifact_id: fields.artifact_id,
    content_sha256: fields.content_sha256,
    expires_at_ms: fields.expires_at_ms,
  };
}

function canonicalHttpsOrigin(origin: unknown): string | null {
  if (typeof origin !== "string" || origin.length === 0 || origin.length > 512)
    return null;
  try {
    const parsed = new URL(origin);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    )
      return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** The only legacy-key derivation: the exact server-issued opaque fetch URL. */
export async function socialExportKey(
  value: unknown,
  origin: string,
): Promise<string | null> {
  const base = canonicalHttpsOrigin(origin);
  if (!base || typeof value !== "string" || value.length > 1024) return null;
  const match = /^\/_social\/media\/([a-f0-9]{64})$/.exec(
    value.slice(base.length),
  );
  if (!value.startsWith(base) || !match) return null;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(match[1]),
  );
  return (
    "social-exports/v1/" +
    Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")
  );
}

/** Private, server-created receipt; never accepted through a browser route. */
export interface SocialExportReceipt {
  key: string;
  url: string;
  scope: SocialScope;
  artifact_id: string;
  content_sha256: string;
  expires_at_ms: number;
}
interface ReceiptRow {
  key: string;
  owner_id: string;
  project_id: string;
  url: string;
  artifact_id: string;
  content_sha256: string;
  expires_at_ms: number;
  next_check_at_ms: number;
  review_id: string | null;
  confirmed: number;
}

export class SocialExportLedger {
  constructor(
    private sql: SqlLike,
    private transaction: <T>(fn: () => T) => T,
    readOnly = false,
  ) {
    if (readOnly) return;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS social_export_receipts(key TEXT PRIMARY KEY,owner_id TEXT NOT NULL,project_id TEXT NOT NULL,url TEXT NOT NULL UNIQUE,artifact_id TEXT NOT NULL,content_sha256 TEXT NOT NULL,expires_at_ms INTEGER NOT NULL,next_check_at_ms INTEGER NOT NULL,review_id TEXT,confirmed INTEGER NOT NULL DEFAULT 0)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS social_export_due ON social_export_receipts(owner_id,project_id,next_check_at_ms,key)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS social_export_backfill(owner_id TEXT NOT NULL,project_id TEXT NOT NULL,after_rowid INTEGER NOT NULL,PRIMARY KEY(owner_id,project_id))",
    );
  }
  register(receipt: SocialExportReceipt): void {
    const snap = snapshotExportReceipt(receipt);
    if (!snap) throw new Error("SOCIAL_EXPORT_RECEIPT_INVALID");
    const previous = rows<ReceiptRow>(
      this.sql,
      "SELECT * FROM social_export_receipts WHERE key=? OR url=?",
      snap.key,
      snap.url,
    )[0];
    if (previous) {
      if (
        previous.key !== snap.key ||
        previous.owner_id !== snap.scope.owner_id ||
        previous.project_id !== snap.scope.project_id ||
        previous.url !== snap.url ||
        previous.artifact_id !== snap.artifact_id ||
        previous.content_sha256 !== snap.content_sha256 ||
        previous.expires_at_ms !== snap.expires_at_ms
      )
        throw new Error("SOCIAL_EXPORT_RECEIPT_CONFLICT");
      return;
    }
    this.sql.exec(
      "INSERT INTO social_export_receipts(key,owner_id,project_id,url,artifact_id,content_sha256,expires_at_ms,next_check_at_ms) VALUES(?,?,?,?,?,?,?,?)",
      snap.key,
      snap.scope.owner_id,
      snap.scope.project_id,
      snap.url,
      snap.artifact_id,
      snap.content_sha256,
      snap.expires_at_ms,
      snap.expires_at_ms,
    );
  }
  confirm(key: string, scope: SocialScope): void {
    this.sql.exec(
      "UPDATE social_export_receipts SET confirmed=1 WHERE key=? AND owner_id=? AND project_id=?",
      key,
      scope.owner_id,
      scope.project_id,
    );
  }
  /** Called inside the same SQLite transaction that creates the review. */
  attach(review: SocialReview): void {
    const previous = rows<ReceiptRow>(
      this.sql,
      "SELECT * FROM social_export_receipts WHERE url=? AND owner_id=? AND project_id=?",
      review.preview.url,
      review.scope.owner_id,
      review.scope.project_id,
    )[0];
    if (!previous) return; // Existing pre-receipt review; bounded backfill handles it.
    if (
      !identity(review.id) ||
      (previous.review_id && previous.review_id !== review.id) ||
      previous.expires_at_ms !== review.export_expires_at_ms ||
      previous.artifact_id !== review.artifact.artifact_id ||
      previous.content_sha256 !== hex(review.artifact.content_sha256)
    )
      throw new Error("SOCIAL_EXPORT_RECEIPT_CONFLICT");
    this.sql.exec(
      "UPDATE social_export_receipts SET review_id=? WHERE key=? AND owner_id=? AND project_id=?",
      review.id,
      previous.key,
      review.scope.owner_id,
      review.scope.project_id,
    );
  }
  due(scope: SocialScope, now: number): ReceiptRow[] {
    return rows<ReceiptRow>(
      this.sql,
      "SELECT * FROM social_export_receipts WHERE owner_id=? AND project_id=? AND next_check_at_ms<=? ORDER BY next_check_at_ms,key LIMIT ?",
      scope.owner_id,
      scope.project_id,
      now,
      BATCH,
    );
  }
  defer(receipt: ReceiptRow, until: number): void {
    this.sql.exec(
      "UPDATE social_export_receipts SET next_check_at_ms=? WHERE key=? AND owner_id=? AND project_id=?",
      until,
      receipt.key,
      receipt.owner_id,
      receipt.project_id,
    );
  }
  complete(receipt: ReceiptRow): void {
    this.sql.exec(
      "DELETE FROM social_export_receipts WHERE key=? AND owner_id=? AND project_id=?",
      receipt.key,
      receipt.owner_id,
      receipt.project_id,
    );
  }
  reviewId(receipt: ReceiptRow): string | null | undefined {
    const row = rows<{ review_id: string | null }>(
      this.sql,
      "SELECT review_id FROM social_export_receipts WHERE key=? AND owner_id=? AND project_id=?",
      receipt.key,
      receipt.owner_id,
      receipt.project_id,
    )[0];
    return row ? row.review_id : undefined;
  }
  next(scope: SocialScope): number | undefined {
    return (
      rows<{ due: number | null }>(
        this.sql,
        "SELECT MIN(next_check_at_ms) AS due FROM social_export_receipts WHERE owner_id=? AND project_id=?",
        scope.owner_id,
        scope.project_id,
      )[0]?.due ?? undefined
    );
  }
  async backfill(scope: SocialScope, origin: string): Promise<boolean> {
    const cursor =
      rows<{ after_rowid: number }>(
        this.sql,
        "SELECT after_rowid FROM social_export_backfill WHERE owner_id=? AND project_id=?",
        scope.owner_id,
        scope.project_id,
      )[0]?.after_rowid ?? 0;
    const page = rows<{ rowid: number; body: string }>(
      this.sql,
      "SELECT rowid,body FROM social_publish_reviews WHERE owner_id=? AND project_id=? AND rowid>? ORDER BY rowid LIMIT ?",
      scope.owner_id,
      scope.project_id,
      cursor,
      BATCH,
    );
    for (const row of page) {
      let review: SocialReview;
      let key: string | null;
      try {
        review = JSON.parse(row.body) as SocialReview;
        key = await socialExportKey(review.preview?.url, origin);
        if (!key || !validReview(review, scope) || !identity(review.id))
          continue;
      } catch {
        // Malformed/unknown old data confers no deletion authority.
        continue;
      }
      try {
        this.transaction(() => {
          this.register({
            key,
            url: review.preview.url as string,
            scope,
            artifact_id: review.artifact.artifact_id as string,
            content_sha256: hex(review.artifact.content_sha256),
            expires_at_ms: review.export_expires_at_ms,
          });
          this.attach(review);
          // This is an old persisted review, not an in-flight new export write.
          this.confirm(key, scope);
        });
      } catch (error) {
        // A receipt conflict/invalid receipt is permanent for this row, so
        // skip it like malformed data. Any other failure is infrastructure
        // (e.g. a locked/full database): rethrow without advancing the
        // cursor so the page is retried instead of leaking the export.
        // Rows already registered in this page re-register idempotently.
        if (
          error instanceof Error &&
          (error.message === "SOCIAL_EXPORT_RECEIPT_CONFLICT" ||
            error.message === "SOCIAL_EXPORT_RECEIPT_INVALID")
        )
          continue;
        throw error;
      }
    }
    if (page.length)
      this.sql.exec(
        "INSERT INTO social_export_backfill(owner_id,project_id,after_rowid) VALUES(?,?,?) ON CONFLICT(owner_id,project_id) DO UPDATE SET after_rowid=excluded.after_rowid",
        scope.owner_id,
        scope.project_id,
        page.at(-1)!.rowid,
      );
    return page.length === BATCH;
  }
}

function validReview(review: SocialReview, scope: SocialScope): boolean {
  const media = review?.body?.media;
  // A preview that carries a hash or lease expiry must describe this same
  // export, as the journal's referenceState already requires; a mismatch is
  // malformed stored data and confers no deletion authority. Legacy previews
  // carrying neither field keep their existing cleanup path.
  const previewSha = review?.preview?.content_sha256;
  const previewExpires = review?.preview?.expires_at;
  return (
    (previewSha === undefined ||
      (HASH.test(hex(previewSha)) &&
        hex(previewSha) === hex(review.artifact?.content_sha256))) &&
    (previewExpires === undefined ||
      (typeof previewExpires === "string" &&
        Date.parse(previewExpires) === review.export_expires_at_ms)) &&
    review?.scope?.owner_id === scope.owner_id &&
    review.scope.project_id === scope.project_id &&
    typeof review.approved === "boolean" &&
    (review.post_id === undefined ||
      (review.approved === true && identity(review.post_id))) &&
    identity(review.id) &&
    Number.isSafeInteger(review.expires_at_ms) &&
    review.expires_at_ms > 0 &&
    Number.isSafeInteger(review.export_expires_at_ms) &&
    review.export_expires_at_ms > 0 &&
    identity(review.artifact?.artifact_id) &&
    HASH.test(hex(review.artifact.content_sha256)) &&
    typeof review.preview?.url === "string" &&
    Array.isArray(media) &&
    media.length === 1 &&
    media[0]?.url === review.preview.url
  );
}

/** The publisher will never fetch the export again: every target published,
 * or the whole post cancelled (the publisher moves no target out of
 * "cancelled"). A failed target can still be retried, so it is not finished. */
function finished(review: SocialReview, post: PublisherPost): boolean {
  const cancelled = post?.status === "cancelled";
  if (
    post?.id !== review.post_id ||
    (post.status !== "published" && !cancelled) ||
    !Array.isArray(post.targets) ||
    !Array.isArray(review.targets) ||
    review.targets.length < 1 ||
    review.targets.length > 3 ||
    post.targets.length !== review.targets.length
  )
    return false;
  const accounts = review.targets.map((target) => target.account_id);
  // A target the journal's qualifiedPost() would refuse to record — no
  // distinct target identity, or a platform outside the publisher's set —
  // is a malformed publisher reply, and confers no deletion authority.
  return (
    accounts.every(identity) &&
    new Set(accounts).size === accounts.length &&
    new Set(post.targets.map((target) => target?.id)).size ===
      accounts.length &&
    new Set(post.targets.map((target) => target?.account_id)).size ===
      accounts.length &&
    post.targets.every(
      (target) =>
        target &&
        identity(target.id) &&
        ["x", "instagram", "tiktok"].includes(target.platform) &&
        accounts.includes(target.account_id) &&
        (cancelled
          ? target.status === "cancelled"
          : target.status === "published" &&
            typeof target.remote_id === "string" &&
            hasVisibleContent(target.remote_id)),
    )
  );
}

function matches(object: R2Object, receipt: ReceiptRow): boolean {
  const meta = object.customMetadata;
  const checksum = object.checksums?.sha256;
  return (
    object.key === receipt.key &&
    meta?.schema === "spawn-social-export-v1" &&
    meta.owner_id === receipt.owner_id &&
    meta.project_id === receipt.project_id &&
    meta.artifact_id === receipt.artifact_id &&
    meta.content_sha256 === receipt.content_sha256 &&
    meta.expires_at_ms === String(receipt.expires_at_ms) &&
    Number.isSafeInteger(object.size) &&
    object.size > 0 &&
    object.size <= 32 * 1024 * 1024 &&
    meta.size_bytes === String(object.size) &&
    !!checksum &&
    Array.from(new Uint8Array(checksum), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("") === receipt.content_sha256
  );
}

/** One bounded server lifecycle iteration. No bucket enumeration or publisher writes. */
export class SocialExportCleanup {
  private now: () => number;
  constructor(
    private deps: {
      scope: SocialScope;
      origin: string;
      journal: SocialJournal;
      bucket: Pick<R2Bucket, "head" | "delete">;
      publisher?: Pick<PublisherClient, "request">;
      now?: () => number;
    },
  ) {
    this.now = deps.now ?? Date.now;
  }
  private currentTime(): number {
    if (typeof this.now !== "function") {
      throw new Error("SOCIAL_EXPORT_CLOCK_INVALID");
    }
    let value: number;
    try {
      value = this.now();
    } catch {
      throw new Error("SOCIAL_EXPORT_CLOCK_INVALID");
    }
    if (!validClock(value)) throw new Error("SOCIAL_EXPORT_CLOCK_INVALID");
    return value;
  }
  async run(): Promise<{
    scanned: number;
    deleted: number;
    completed: number;
    next_at_ms?: number;
  }> {
    const { scope, journal, bucket } = this.deps;
    const startNow = this.currentTime();
    const more = await journal.exports.backfill(scope, this.deps.origin);
    const result = { scanned: 0, deleted: 0, completed: 0 };
    let reads = 0;
    for (const receipt of journal.exports.due(scope, startNow)) {
      if (reads >= 4) break;
      const now = this.currentTime();
      result.scanned++;
      // A hold gets a new due time BEFORE any await. Older held rows cannot starve later exports.
      journal.exports.defer(receipt, now + RECHECK_MS);
      try {
        const review = receipt.review_id
          ? journal.get(scope, receipt.review_id)
          : null;
        if (
          !KEY.test(receipt.key) ||
          receipt.expires_at_ms > now ||
          (receipt.review_id && !review)
        )
          continue;
        if (
          review &&
          (!validReview(review, scope) ||
            review.export_expires_at_ms !== receipt.expires_at_ms ||
            review.preview.url !== receipt.url ||
            review.artifact.artifact_id !== receipt.artifact_id ||
            hex(review.artifact.content_sha256) !== receipt.content_sha256)
        )
          continue;
        if (review?.approved) {
          if (!identity(review.post_id) || !this.deps.publisher) continue;
          reads++;
          const post = (
            await this.deps.publisher.request<PublisherPost>(
              scope,
              "/v1/posts/" + review.post_id,
              { timeoutMs: 5000 },
            )
          ).data;
          if (!finished(review, post)) continue;
        } else if (review && review.expires_at_ms > this.currentTime()) continue;
        const object = await bucket.head(receipt.key);
        // Recheck the synchronous journal after remote reads. No new approval or attachment can be swept.
        if (
          journal.exports.reviewId(receipt) !== receipt.review_id ||
          (review &&
            JSON.stringify(journal.get(scope, review.id)) !==
              JSON.stringify(review))
        )
          continue;
        if (!object) {
          if (receipt.confirmed) {
            journal.exports.complete(receipt);
            result.completed++;
          }
          continue; // Unconfirmed/uncertain writes retain their receipt for later recovery.
        }
        if (!matches(object, receipt)) continue;
        await bucket.delete(receipt.key);
        journal.exports.complete(receipt);
        result.deleted++;
        result.completed++;
      } catch {
        // Publisher/R2 outage or malformed status: retain the object and retry the durable receipt.
      }
    }
    const endNow = this.currentTime();
    const next = journal.exports.next(scope);
    const due = more ? Math.min(next ?? Infinity, endNow + 1000) : next;
    return {
      ...result,
      ...(due === undefined
        ? {}
        : { next_at_ms: Math.max(endNow + 1000, due) }),
    };
  }
}
