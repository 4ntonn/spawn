import { sha256 } from "@noble/hashes/sha2.js";
import { hasVisibleContent } from "../../../src/features/models/providerDisplaySchema";
import { hash, rows, type SqlLike } from "../common";
import type { PublisherPost, SocialScope } from "./publisher-client";
import { SocialExportLedger } from "./export-cleanup";
export interface SocialReview {
  id: string;
  scope: SocialScope;
  body: Record<string, unknown>;
  request_hash: string;
  idempotency_key: string;
  expires_at_ms: number;
  export_expires_at_ms: number;
  approved: boolean;
  post_id?: string;
  preview: Record<string, unknown>;
  artifact: Record<string, unknown>;
  targets: Record<string, unknown>[];
}
export interface SocialJournalPort {
  create(review: SocialReview): void;
  get(scope: SocialScope, id: string): SocialReview | null;
  approve(scope: SocialScope, id: string, hash: string): SocialReview;
  link(scope: SocialScope, id: string, postId: string): void;
  post(scope: SocialScope, postId: string): SocialReview | null;
  beginObservation(scope: SocialScope, reviewId: string): number;
  observe(
    scope: SocialScope,
    reviewId: string,
    revision: number,
    post: PublisherPost,
  ): void;
}
export interface SocialExportReferencePointer {
  owner_id: string;
  project_id: string;
  key: string;
  etag: string;
  expires_at_ms: number;
  artifact_id: string;
  content_sha256: string;
}
export type SocialExportReferenceState = "active" | "inactive" | "unknown";
interface PostObservation {
  revision: number;
  request_hash: string;
  post_id: string | null;
  version: number | null;
  status: string | null;
  targets: PublisherPost["targets"] | null;
  // Publication evidence is validated in observe() before the targets
  // are projected (the projection drops remote_id); only this
  // confirmation is retained for the read-only recheck, never raw IDs.
  // Absent on observations written before it existed: a published post
  // without it is unconfirmed and its export stays retained.
  published_confirmed?: boolean;
  state: "active" | "terminal" | "unknown";
}
const label = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[A-Za-z0-9_-]{1,160}$/.test(value) &&
  value.trim() === value;
const checksum = (value: unknown): string | null =>
  typeof value === "string" &&
  /^(?:sha256:)?[a-f0-9]{64}$/.test(value) &&
  value.trim() === value
    ? value.replace(/^sha256:/, "")
    : null;
const expiration = (value: unknown): value is number =>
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
function snapshotReferencePointer(
  value: unknown,
): SocialExportReferencePointer | null {
  const fields = snapshotDataFields(value, [
    "owner_id",
    "project_id",
    "key",
    "etag",
    "expires_at_ms",
    "artifact_id",
    "content_sha256",
  ]);
  if (
    !fields ||
    !label(fields.owner_id) ||
    !label(fields.project_id) ||
    !label(fields.artifact_id) ||
    typeof fields.key !== "string" ||
    !/^social-exports\/v1\/[a-f0-9]{64}$/.test(fields.key) ||
    fields.key.trim() !== fields.key ||
    typeof fields.etag !== "string" ||
    fields.etag.length < 1 ||
    fields.etag.length > 256 ||
    /[\u0000-\u0020\u007f]/.test(fields.etag) ||
    !expiration(fields.expires_at_ms) ||
    typeof fields.content_sha256 !== "string" ||
    checksum(fields.content_sha256) !== fields.content_sha256
  )
    return null;
  return {
    owner_id: fields.owner_id,
    project_id: fields.project_id,
    key: fields.key,
    etag: fields.etag,
    expires_at_ms: fields.expires_at_ms,
    artifact_id: fields.artifact_id,
    content_sha256: fields.content_sha256,
  };
}
function exportKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 1024) return null;
  try {
    const url = new URL(value);
    const match = /^\/_social\/media\/([a-f0-9]{64})$/.exec(url.pathname);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.href !== value ||
      !match ||
      match[0] !== url.pathname
    )
      return null;
    const digest = sha256(new TextEncoder().encode(match[1]));
    return (
      "social-exports/v1/" +
      Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
    );
  } catch {
    return null;
  }
}
function qualifiedPost(review: SocialReview, value: PublisherPost): boolean {
  if (
    !value ||
    typeof value !== "object" ||
    !review.body ||
    typeof review.body !== "object" ||
    Array.isArray(review.body) ||
    value.id !== review.post_id ||
    !label(value.id) ||
    !Number.isSafeInteger(value.version) ||
    value.version < 1 ||
    !label(value.status) ||
    !Array.isArray(value.targets) ||
    !Array.isArray(review.targets) ||
    review.targets.length < 1 ||
    review.targets.length > 3 ||
    value.targets.length !== review.targets.length ||
    !review.targets.every(
      (target) =>
        target !== null && typeof target === "object" && !Array.isArray(target),
    ) ||
    hash(review.body.targets) !== hash(review.targets)
  )
    return false;
  const accounts = review.targets.map((target) => target.account_id);
  return (
    accounts.every(label) &&
    new Set(accounts).size === accounts.length &&
    new Set(value.targets.map((target) => target?.id)).size ===
      accounts.length &&
    new Set(value.targets.map((target) => target?.account_id)).size ===
      accounts.length &&
    value.targets.every(
      (target) =>
        target &&
        label(target.id) &&
        accounts.includes(target.account_id) &&
        ["x", "instagram", "tiktok"].includes(target.platform) &&
        label(target.status),
    )
  );
}
function terminalPost(
  status: string | null,
  targets: PublisherPost["targets"] | null,
  publishedConfirmed: boolean | undefined,
): boolean {
  if (!targets?.length) return false;
  // A cancelled post is finished, as export cleanup already treats it:
  // the publisher moves no target out of "cancelled", and cancellation
  // needs no publication evidence. A failed target can still be
  // retried, so "failed" and "partially_published" posts are not
  // terminal either: the export they reference must stay retained,
  // exactly as finished() in export-cleanup.ts already holds it.
  // Published status alone is not confirmation either: finished()
  // releases only when every published target carries a visible
  // remote_id, so the journal requires the same evidence, validated
  // in observe() before the stored targets are projected.
  if (status === "cancelled")
    return targets.every((target) => target.status === "cancelled");
  return (
    status === "published" &&
    publishedConfirmed === true &&
    targets.every((target) => target.status === "published")
  );
}
// Ordinal ID order: localeCompare would make the identity hash depend on the
// host locale, and some locales ignore "-"/"_" so tied IDs keep input order.
const identities = (targets: PublisherPost["targets"]) =>
  targets
    .map(({ id, account_id, platform }) => ({ id, account_id, platform }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
export class SocialJournalError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}
function storedReview(body: string): SocialReview {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    throw new SocialJournalError("SOCIAL_REVIEW_INTEGRITY_FAILED", 503);
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new SocialJournalError("SOCIAL_REVIEW_INTEGRITY_FAILED", 503);
  return value as SocialReview;
}
// The row columns are the lookup identity; a body naming another review,
// scope, or post is corrupt even when it parses, as referenceState()
// already treats it. Callers must not approve/link/observe it as the
// review they asked for.
function storedReviewFor(
  body: string,
  scope: SocialScope,
  expected: { id: string; post_id: string | undefined },
): SocialReview {
  const review = storedReview(body);
  if (
    review.id !== expected.id ||
    review.post_id !== expected.post_id ||
    review.scope?.owner_id !== scope.owner_id ||
    review.scope?.project_id !== scope.project_id
  )
    throw new SocialJournalError("SOCIAL_REVIEW_INTEGRITY_FAILED", 503);
  return review;
}
/** Workspace SQLite transaction journal. Review survives reloads and uncertain API results. */
export class SocialJournal implements SocialJournalPort {
  readonly exports: SocialExportLedger;
  constructor(
    private sql: SqlLike,
    private transaction: <T>(fn: () => T) => T,
    private now = Date.now,
    readOnly = false,
  ) {
    this.exports = new SocialExportLedger(sql, transaction, readOnly);
    if (readOnly) return;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS social_publish_reviews(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,project_id TEXT NOT NULL,post_id TEXT,body TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS social_publish_post_owner ON social_publish_reviews(owner_id,project_id,post_id)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS social_publish_observations(review_id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,project_id TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL)",
    );
  }
  create(review: SocialReview): void {
    this.transaction(() => {
      // A create that committed but whose response was lost is retried
      // identically, as approve/link replays already allow: the stored
      // review (including later approval/post link) stays authoritative,
      // and only the same id carrying a different request conflicts.
      const existing = rows<{ body: string }>(
        this.sql,
        "SELECT body FROM social_publish_reviews WHERE id=?",
        review.id,
      );
      if (existing.length) {
        const stored = storedReview(existing[0].body);
        if (
          stored.scope?.owner_id !== review.scope.owner_id ||
          stored.scope?.project_id !== review.scope.project_id ||
          stored.request_hash !== review.request_hash ||
          stored.idempotency_key !== review.idempotency_key
        )
          throw new SocialJournalError("SOCIAL_REVIEW_CONFLICT", 409);
        this.exports.attach(stored);
        return;
      }
      this.sql.exec(
        "INSERT INTO social_publish_reviews(id,owner_id,project_id,body) VALUES(?,?,?,?)",
        review.id,
        review.scope.owner_id,
        review.scope.project_id,
        JSON.stringify(review),
      );
      this.exports.attach(review);
    });
  }
  get(scope: SocialScope, id: string): SocialReview | null {
    const found = rows<{ id: string; post_id: string | null; body: string }>(
      this.sql,
      "SELECT id,post_id,body FROM social_publish_reviews WHERE id=? AND owner_id=? AND project_id=?",
      id,
      scope.owner_id,
      scope.project_id,
    );
    return found.length
      ? storedReviewFor(found[0].body, scope, {
          id: found[0].id,
          post_id: found[0].post_id ?? undefined,
        })
      : null;
  }
  private readClock(): number | null {
    if (typeof this.now !== "function") return null;
    try {
      const now = this.now();
      return expiration(now) ? now : null;
    } catch {
      return null;
    }
  }
  approve(scope: SocialScope, id: string, hash: string): SocialReview {
    return this.transaction(() => {
      const review = this.get(scope, id);
      if (!review) throw new SocialJournalError("SOCIAL_REVIEW_NOT_FOUND", 404);
      if (
        typeof review.approved !== "boolean" ||
        !expiration(review.expires_at_ms)
      )
        throw new SocialJournalError("SOCIAL_REVIEW_INTEGRITY_FAILED", 503);
      if (review.request_hash !== hash)
        throw new SocialJournalError("SOCIAL_REVIEW_CHANGED", 409);
      if (!review.approved) {
        const now = this.readClock();
        if (now === null)
          throw new SocialJournalError("SOCIAL_CLOCK_INVALID", 500);
        if (review.expires_at_ms <= now)
          throw new SocialJournalError("SOCIAL_REVIEW_EXPIRED", 409);
        review.approved = true;
        this.sql.exec(
          "UPDATE social_publish_reviews SET body=? WHERE id=? AND owner_id=? AND project_id=?",
          JSON.stringify(review),
          id,
          scope.owner_id,
          scope.project_id,
        );
      }
      return review;
    });
  }
  link(scope: SocialScope, id: string, postId: string): void {
    this.transaction(() => {
      if (!label(postId))
        throw new SocialJournalError("SOCIAL_POST_ID_INVALID", 422);
      const review = this.get(scope, id);
      if (review?.approved !== true || (review.post_id && review.post_id !== postId))
        throw new SocialJournalError("SOCIAL_REVIEW_CONFLICT", 409);
      // One review per publisher post, as one post per review above: post()
      // resolves a post ID to a single review.
      if (
        rows(
          this.sql,
          "SELECT 1 FROM social_publish_reviews WHERE post_id=? AND owner_id=? AND project_id=? AND id<>? LIMIT 1",
          postId,
          scope.owner_id,
          scope.project_id,
          id,
        ).length
      )
        throw new SocialJournalError("SOCIAL_REVIEW_CONFLICT", 409);
      review.post_id = postId;
      this.sql.exec(
        "UPDATE social_publish_reviews SET post_id=?,body=? WHERE id=? AND owner_id=? AND project_id=?",
        postId,
        JSON.stringify(review),
        id,
        scope.owner_id,
        scope.project_id,
      );
    });
  }
  post(scope: SocialScope, postId: string): SocialReview | null {
    const found = rows<{ id: string; post_id: string | null; body: string }>(
      this.sql,
      "SELECT id,post_id,body FROM social_publish_reviews WHERE post_id=? AND owner_id=? AND project_id=?",
      postId,
      scope.owner_id,
      scope.project_id,
    );
    return found.length
      ? storedReviewFor(found[0].body, scope, {
          id: found[0].id,
          post_id: found[0].post_id ?? undefined,
        })
      : null;
  }
  private observation(
    scope: SocialScope,
    reviewId: string,
  ): PostObservation | null {
    const found = rows<{ body: string; body_hash: string }>(
      this.sql,
      "SELECT body,body_hash FROM social_publish_observations WHERE review_id=? AND owner_id=? AND project_id=?",
      reviewId,
      scope.owner_id,
      scope.project_id,
    );
    if (!found.length) return null;
    let value: PostObservation;
    try {
      value = JSON.parse(found[0].body) as PostObservation;
    } catch {
      throw new SocialJournalError("SOCIAL_OBSERVATION_INTEGRITY_FAILED", 503);
    }
    if (
      !value ||
      typeof value !== "object" ||
      hash(value) !== found[0].body_hash ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < 1
    )
      throw new SocialJournalError("SOCIAL_OBSERVATION_INTEGRITY_FAILED", 503);
    return value;
  }
  private saveObservation(
    scope: SocialScope,
    reviewId: string,
    observation: PostObservation,
  ): void {
    this.sql.exec(
      "INSERT INTO social_publish_observations VALUES(?,?,?,?,?) ON CONFLICT(review_id) DO UPDATE SET body=excluded.body,body_hash=excluded.body_hash WHERE owner_id=excluded.owner_id AND project_id=excluded.project_id",
      reviewId,
      scope.owner_id,
      scope.project_id,
      JSON.stringify(observation),
      hash(observation),
    );
    // The scope fence above updates zero rows when a stored row for this
    // review belongs to another scope. That must fail closed: returning a
    // revision that was never persisted would make observe() silently
    // drop every later publisher state for this review.
    const saved = this.observation(scope, reviewId);
    if (!saved || hash(saved) !== hash(observation))
      throw new SocialJournalError(
        "SOCIAL_OBSERVATION_INTEGRITY_FAILED",
        503,
      );
  }
  /** Existing outbound post calls receive a durable observation revision first.
   * A lost response or an older GET cannot turn a newer retry into terminal. */
  beginObservation(scope: SocialScope, reviewId: string): number {
    return this.transaction(() => {
      const review = this.get(scope, reviewId);
      if (review?.approved !== true)
        throw new SocialJournalError("SOCIAL_REVIEW_NOT_FOUND", 404);
      const prior = this.observation(scope, reviewId);
      const revision = (prior?.revision ?? 0) + 1;
      if (!Number.isSafeInteger(revision))
        throw new SocialJournalError("SOCIAL_OBSERVATION_LIMIT_REACHED", 409);
      if (prior && prior.request_hash !== review.request_hash)
        throw new SocialJournalError("SOCIAL_REVIEW_CHANGED", 409);
      this.saveObservation(scope, reviewId, {
        revision,
        request_hash: review.request_hash,
        post_id: review.post_id ?? null,
        version: prior?.version ?? null,
        status: prior?.status ?? null,
        targets: prior?.targets ?? null,
        published_confirmed: prior?.published_confirmed,
        state: "unknown",
      });
      return revision;
    });
  }
  /** Only the mounted adapter supplies guarded PublisherClient responses here;
   * hashes provide integrity, never publisher authentication. */
  observe(
    scope: SocialScope,
    reviewId: string,
    revision: number,
    post: PublisherPost,
  ): void {
    this.transaction(() => {
      const review = this.get(scope, reviewId),
        prior = this.observation(scope, reviewId);
      if (
        review?.approved !== true ||
        !prior ||
        prior.revision !== revision ||
        prior.request_hash !== review.request_hash
      )
        return;
      const observation: PostObservation = { ...prior, state: "unknown" };
      if (
        qualifiedPost(review, post) &&
        (!prior.version || post.version >= prior.version) &&
        (!prior.targets ||
          hash(identities(prior.targets)) === hash(identities(post.targets)))
      ) {
        observation.post_id = post.id;
        observation.version = post.version;
        observation.status = post.status;
        // Validate the publication evidence now, before the projection
        // below drops remote_id: a published post is confirmed only
        // when every target is published with a visible remote_id,
        // the same evidence finished() in export-cleanup.ts requires.
        // Only the confirmation is retained, not the raw IDs.
        observation.published_confirmed =
          post.status === "published" &&
          post.targets.every(
            (target) =>
              target.status === "published" &&
              typeof target.remote_id === "string" &&
              hasVisibleContent(target.remote_id),
          );
        observation.targets = post.targets.map(
          ({ id, account_id, platform, status }) => ({
            id,
            account_id,
            platform,
            status,
          }),
        );
        observation.state = terminalPost(
          post.status,
          observation.targets,
          observation.published_confirmed,
        )
          ? "terminal"
          : ["queued", "publishing"].includes(post.status) ||
              post.targets.some((target) =>
                ["queued", "publishing"].includes(target.status),
              )
            ? "active"
            : "unknown";
      }
      this.saveObservation(scope, reviewId, observation);
    });
  }
  /** Read-only cleanup decision. The caller separately fences the immutable R2
   * key/etag/metadata; this journal never authorizes a replacement object. */
  referenceState(
    pointer: Readonly<SocialExportReferencePointer>,
  ): SocialExportReferenceState {
    const snap = snapshotReferencePointer(pointer);
    if (!snap) return "unknown";
    const now = this.readClock();
    if (now === null) return "unknown";
    if (snap.expires_at_ms > now) return "active";
    try {
      // Older reviews contain the raw lease URL, not an indexed export key.
      // Bound compatibility lookup and retain if the whole owned set is unclear.
      const found = rows<{ id: string; post_id: string | null; body: string }>(
        this.sql,
        "SELECT id,post_id,body FROM social_publish_reviews WHERE owner_id=? AND project_id=? LIMIT 257",
        snap.owner_id,
        snap.project_id,
      );
      if (found.length > 256) return "unknown";
      let state: SocialExportReferenceState = "inactive";
      for (const row of found) {
        const review = JSON.parse(row.body) as SocialReview;
        if (
          !review ||
          typeof review !== "object" ||
          !review.body ||
          !review.preview
        )
          return "unknown";
        const media = review.body.media;
        const bodyKey =
          Array.isArray(media) && media.length === 1
            ? exportKey(media[0]?.url)
            : null;
        const previewKey = exportKey(review.preview.url);
        if (!bodyKey || !previewKey) return "unknown";
        if (bodyKey !== snap.key && previewKey !== snap.key) continue;
        if (
          bodyKey !== snap.key ||
          previewKey !== snap.key ||
          review.id !== row.id ||
          review.scope?.owner_id !== snap.owner_id ||
          review.scope?.project_id !== snap.project_id ||
          review.post_id !== (row.post_id ?? undefined) ||
          review.artifact?.artifact_id !== snap.artifact_id ||
          checksum(review.artifact?.content_sha256) !== snap.content_sha256 ||
          checksum(review.preview.content_sha256) !== snap.content_sha256 ||
          review.export_expires_at_ms !== snap.expires_at_ms ||
          Date.parse(String(review.preview.expires_at)) !==
            snap.expires_at_ms ||
          !expiration(review.expires_at_ms) ||
          typeof review.approved !== "boolean"
        )
          return "unknown";
        if (!review.approved && !review.post_id) {
          if (review.expires_at_ms > now) state = "active";
          continue;
        }
        if (!review.approved || !review.post_id) {
          if (state !== "active") state = "unknown";
          continue;
        }
        const observation = this.observation(review.scope, review.id);
        if (
          !observation ||
          observation.request_hash !== review.request_hash ||
          observation.post_id !== review.post_id ||
          !observation.version ||
          !observation.targets ||
          !qualifiedPost(review, {
            id: observation.post_id,
            version: observation.version,
            status: observation.status ?? "",
            targets: observation.targets,
            publish_at: "",
          })
        ) {
          if (state !== "active") state = "unknown";
          continue;
        }
        if (observation.state === "active") state = "active";
        else if (
          observation.state !== "terminal" ||
          !terminalPost(
            observation.status,
            observation.targets,
            observation.published_confirmed,
          )
        ) {
          if (state !== "active") state = "unknown";
        }
      }
      return state;
    } catch {
      return "unknown";
    }
  }
}
