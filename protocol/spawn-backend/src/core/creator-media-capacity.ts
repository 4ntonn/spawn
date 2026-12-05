import { assert, DomainError, hash, rows, type SqlLike } from "../common";

export const CREATOR_MEDIA_STORAGE_BYTES = 1024 * 1024 * 1024;
export const CREATOR_ANALYSIS_RECORD_BYTES = 32 * 1024 * 1024;
export const CREATOR_ANALYSIS_PENDING_BYTES = 2 * 1024 * 1024;

function parseRecord(raw: unknown, code: string): Record<string, unknown> {
  assert(typeof raw === "string", code, 500);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DomainError(code, 500);
  }
  assert(
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
    code,
    500,
  );
  return parsed as Record<string, unknown>;
}

function addNonNegativeBytes(total: number, value: unknown): number {
  assert(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    "CREATOR_MEDIA_STORAGE_CORRUPT",
    500,
  );
  const next = total + value;
  assert(Number.isSafeInteger(next), "CREATOR_MEDIA_STORAGE_CORRUPT", 500);
  return next;
}

function optionalObject(
  parent: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const value = parent[key];
  if (value === undefined || value === null) return null;
  assert(
    typeof value === "object" && !Array.isArray(value),
    "CREATOR_MEDIA_STORAGE_CORRUPT",
    500,
  );
  return value as Record<string, unknown>;
}

function addOptionalBytes(total: number, value: unknown): number {
  if (value === undefined || value === null) return total;
  return addNonNegativeBytes(total, value);
}

export function creatorMediaUsage(
  sql: SqlLike,
  owner: string,
  project: string,
) {
  const tables = new Set(
    rows<{ name: string }>(
      sql,
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('creator_clips','creator_analyses','creator_sources','creator_clip_suggestions','creator_source_imports')",
    ).map((row) => row.name),
  );
  let source_bytes = 0, clip_bytes = 0, analysis_audio_bytes = 0, pending_cleanup_bytes = 0;
  if (tables.has("creator_sources")) {
    for (const row of rows<{ body: unknown; body_hash: string }>(sql, "SELECT body,body_hash FROM creator_sources WHERE owner=? AND project=?", owner, project)) {
      const record = parseRecord(row.body, "CREATOR_SOURCE_RECORD_CORRUPT");
      assert(hash(record) === row.body_hash, "CREATOR_SOURCE_RECORD_CORRUPT", 500);
      const source = optionalObject(record, "source");
      const descriptor = source ? optionalObject(source, "descriptor") : null;
      const bytes = descriptor?.bytes;
      let state: string | undefined;
      if (record.retirement !== undefined) {
        assert(
          record.retirement !== null &&
            typeof record.retirement === "object" &&
            !Array.isArray(record.retirement),
          "CREATOR_MEDIA_STORAGE_CORRUPT",
          500,
        );
        const rawState = (record.retirement as { state?: unknown }).state;
        assert(
          typeof rawState === "string" &&
            ["pending", "deleting", "failed", "removed"].includes(rawState),
          "CREATOR_MEDIA_STORAGE_CORRUPT",
          500,
        );
        state = rawState;
      }
      assert(
        typeof bytes === "number" &&
          Number.isSafeInteger(bytes) &&
          bytes > 0,
        "CREATOR_MEDIA_STORAGE_CORRUPT",
        500,
      );
      if (state !== "removed") source_bytes = addNonNegativeBytes(source_bytes, bytes);
      if (state !== undefined && ["pending", "deleting", "failed"].includes(state))
        pending_cleanup_bytes = addNonNegativeBytes(pending_cleanup_bytes, bytes);
    }
  }
  // A link import holds its full byte cap until it is stored, fails definitely, or times out.
  // An unconfirmed import keeps counting. The reservation is reported with original recordings.
  if (tables.has("creator_source_imports")) {
    for (const row of rows<{ reserved_bytes: unknown }>(
      sql,
      "SELECT reserved_bytes FROM creator_source_imports WHERE owner=? AND project=?",
      owner,
      project,
    )) {
      if (row.reserved_bytes !== null && row.reserved_bytes !== undefined) {
        source_bytes = addNonNegativeBytes(source_bytes, row.reserved_bytes);
      }
    }
  }
  if (tables.has("creator_clips")) {
    for (const row of rows<{ body: unknown }>(
      sql,
      "SELECT body FROM creator_clips WHERE owner=? AND project=?",
      owner,
      project,
    )) {
      const record = parseRecord(row.body, "CREATOR_MEDIA_STORAGE_CORRUPT");
      const clip = optionalObject(record, "clip");
      const output = clip ? optionalObject(clip, "output") : null;
      clip_bytes = addOptionalBytes(clip_bytes, output?.bytes);
    }
  }
  if (tables.has("creator_analyses")) {
    for (const row of rows<{ body: unknown }>(
      sql,
      "SELECT body FROM creator_analyses WHERE owner=? AND project=?",
      owner,
      project,
    )) {
      const record = parseRecord(row.body, "CREATOR_MEDIA_STORAGE_CORRUPT");
      const analysis = optionalObject(record, "analysis");
      const audio = analysis ? optionalObject(analysis, "audio") : null;
      analysis_audio_bytes = addOptionalBytes(
        analysis_audio_bytes,
        audio?.bytes,
      );
    }
  }
  let suggestion_bytes = 0;
  if (tables.has("creator_clip_suggestions")) {
    for (const row of rows<{ body: unknown }>(
      sql,
      "SELECT body FROM creator_clip_suggestions WHERE owner=? AND project=?",
      owner,
      project,
    )) {
      const record = parseRecord(row.body, "CREATOR_MEDIA_STORAGE_CORRUPT");
      suggestion_bytes = addOptionalBytes(
        suggestion_bytes,
        record.rendered_bytes,
      );
      analysis_audio_bytes = addOptionalBytes(
        analysis_audio_bytes,
        record.audio_reserved_bytes,
      );
    }
  }
  const used_bytes = source_bytes + clip_bytes + analysis_audio_bytes + suggestion_bytes;
  assert([source_bytes, clip_bytes, analysis_audio_bytes, suggestion_bytes, pending_cleanup_bytes, used_bytes].every((value) => Number.isSafeInteger(value) && value >= 0) && pending_cleanup_bytes <= source_bytes, "CREATOR_MEDIA_STORAGE_CORRUPT", 500);
  return { used_bytes, limit_bytes: CREATOR_MEDIA_STORAGE_BYTES, source_bytes, clip_bytes, analysis_audio_bytes, pending_cleanup_bytes };
}

export function assertCreatorMediaCapacity(sql: SqlLike, owner: string, project: string, additional: number) {
  const reserved = creatorMediaUsage(sql, owner, project).used_bytes;
  assert(
      Number.isSafeInteger(additional) &&
      additional > 0 &&
      reserved + additional <= CREATOR_MEDIA_STORAGE_BYTES,
    "CREATOR_MEDIA_STORAGE_LIMIT",
    409,
  );
}
