import { assert, hash, rows, type SqlLike } from "../common";

export const CREATOR_MEDIA_STORAGE_BYTES = 1024 * 1024 * 1024;
export const CREATOR_ANALYSIS_RECORD_BYTES = 32 * 1024 * 1024;
export const CREATOR_ANALYSIS_PENDING_BYTES = 2 * 1024 * 1024;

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
    for (const row of rows<{ body: string; body_hash: string }>(sql, "SELECT body,body_hash FROM creator_sources WHERE owner=? AND project=?", owner, project)) {
      const record = JSON.parse(row.body);
      assert(hash(record) === row.body_hash, "CREATOR_SOURCE_RECORD_CORRUPT", 500);
      const bytes = record.source?.descriptor?.bytes;
      const state = record.retirement?.state;
      assert(Number.isSafeInteger(bytes) && bytes > 0 && (state === undefined || ["pending", "deleting", "failed", "removed"].includes(state)), "CREATOR_MEDIA_STORAGE_CORRUPT", 500);
      if (state !== "removed") source_bytes += bytes;
      if (["pending", "deleting", "failed"].includes(state)) pending_cleanup_bytes += bytes;
    }
  }
  // A link import holds its full byte cap until it is stored, fails definitely, or times out.
  // An unconfirmed import keeps counting. The reservation is reported with original recordings.
  if (tables.has("creator_source_imports"))
    source_bytes += rows<{ bytes: number }>(
      sql,
      "SELECT COALESCE(SUM(reserved_bytes),0) AS bytes FROM creator_source_imports WHERE owner=? AND project=?",
      owner,
      project,
    )[0].bytes;
  if (tables.has("creator_clips"))
    clip_bytes = rows<{ bytes: number }>(
      sql,
      "SELECT COALESCE(SUM(json_extract(body,'$.clip.output.bytes')),0) AS bytes FROM creator_clips WHERE owner=? AND project=?",
      owner,
      project,
    )[0].bytes;
  if (tables.has("creator_analyses"))
    analysis_audio_bytes = rows<{ bytes: number }>(
      sql,
      "SELECT COALESCE(SUM(json_extract(body,'$.analysis.audio.bytes')),0) AS bytes FROM creator_analyses WHERE owner=? AND project=?",
      owner,
      project,
    )[0].bytes;
  let suggestion_bytes = 0;
  if (tables.has("creator_clip_suggestions"))
    suggestion_bytes = rows<{ bytes: number }>(
      sql,
      "SELECT COALESCE(SUM(json_extract(body,'$.rendered_bytes')),0) AS bytes FROM creator_clip_suggestions WHERE owner=? AND project=?",
      owner,
      project,
    )[0].bytes;
  if (tables.has("creator_clip_suggestions"))
    analysis_audio_bytes += rows<{ bytes: number }>(
      sql,
      "SELECT COALESCE(SUM(json_extract(body,'$.audio_reserved_bytes')),0) AS bytes FROM creator_clip_suggestions WHERE owner=? AND project=?",
      owner,
      project,
    )[0].bytes;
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
