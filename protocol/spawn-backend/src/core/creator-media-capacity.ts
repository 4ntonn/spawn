import { assert, DomainError, hash, rows, type SqlLike } from "../common";

export const CREATOR_MEDIA_STORAGE_BYTES = 1024 * 1024 * 1024;
export const CREATOR_ANALYSIS_RECORD_BYTES = 32 * 1024 * 1024;
export const CREATOR_ANALYSIS_PENDING_BYTES = 2 * 1024 * 1024;

function parseRecord(raw: string, code: string): Record<string, unknown> {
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

function addOptionalJsonBytes(total: number, jsonType: unknown, value: unknown): number {
  if (jsonType === null || jsonType === "null") return total;
  assert(jsonType === "integer", "CREATOR_MEDIA_STORAGE_CORRUPT", 500);
  return addNonNegativeBytes(total, value);
}

function assertValidJsonObjectRow(row: { ok: unknown; root: unknown }) {
  assert(
    row.ok === 1 && row.root === "object",
    "CREATOR_MEDIA_STORAGE_CORRUPT",
    500,
  );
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
    for (const row of rows<{ body: string; body_hash: string }>(sql, "SELECT body,body_hash FROM creator_sources WHERE owner=? AND project=?", owner, project)) {
      const record = parseRecord(row.body, "CREATOR_SOURCE_RECORD_CORRUPT");
      assert(hash(record) === row.body_hash, "CREATOR_SOURCE_RECORD_CORRUPT", 500);
      const source = record.source as { descriptor?: { bytes?: unknown } } | undefined;
      const retirement = record.retirement as { state?: unknown } | undefined;
      const bytes = source?.descriptor?.bytes;
      const state = retirement?.state;
      assert(
        typeof bytes === "number" &&
          Number.isSafeInteger(bytes) &&
          bytes > 0 &&
          (state === undefined ||
            (typeof state === "string" &&
              ["pending", "deleting", "failed", "removed"].includes(state))),
        "CREATOR_MEDIA_STORAGE_CORRUPT",
        500,
      );
      if (state !== "removed") source_bytes = addNonNegativeBytes(source_bytes, bytes);
      if (typeof state === "string" && ["pending", "deleting", "failed"].includes(state))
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
    for (const row of rows<{ ok: unknown; root: unknown; t: unknown; bytes: unknown }>(
      sql,
      "SELECT json_valid(body) AS ok, CASE WHEN json_valid(body) THEN json_type(body) END AS root, CASE WHEN json_valid(body) THEN json_type(body,'$.clip.output.bytes') END AS t, CASE WHEN json_valid(body) THEN json_extract(body,'$.clip.output.bytes') END AS bytes FROM creator_clips WHERE owner=? AND project=?",
      owner,
      project,
    )) {
      assertValidJsonObjectRow(row);
      clip_bytes = addOptionalJsonBytes(clip_bytes, row.t, row.bytes);
    }
  }
  if (tables.has("creator_analyses")) {
    for (const row of rows<{ ok: unknown; root: unknown; t: unknown; bytes: unknown }>(
      sql,
      "SELECT json_valid(body) AS ok, CASE WHEN json_valid(body) THEN json_type(body) END AS root, CASE WHEN json_valid(body) THEN json_type(body,'$.analysis.audio.bytes') END AS t, CASE WHEN json_valid(body) THEN json_extract(body,'$.analysis.audio.bytes') END AS bytes FROM creator_analyses WHERE owner=? AND project=?",
      owner,
      project,
    )) {
      assertValidJsonObjectRow(row);
      analysis_audio_bytes = addOptionalJsonBytes(
        analysis_audio_bytes,
        row.t,
        row.bytes,
      );
    }
  }
  let suggestion_bytes = 0;
  if (tables.has("creator_clip_suggestions")) {
    for (const row of rows<{
      ok: unknown;
      root: unknown;
      rt: unknown;
      rendered: unknown;
      at: unknown;
      audio: unknown;
    }>(
      sql,
      "SELECT json_valid(body) AS ok, CASE WHEN json_valid(body) THEN json_type(body) END AS root, CASE WHEN json_valid(body) THEN json_type(body,'$.rendered_bytes') END AS rt, CASE WHEN json_valid(body) THEN json_extract(body,'$.rendered_bytes') END AS rendered, CASE WHEN json_valid(body) THEN json_type(body,'$.audio_reserved_bytes') END AS at, CASE WHEN json_valid(body) THEN json_extract(body,'$.audio_reserved_bytes') END AS audio FROM creator_clip_suggestions WHERE owner=? AND project=?",
      owner,
      project,
    )) {
      assertValidJsonObjectRow(row);
      suggestion_bytes = addOptionalJsonBytes(
        suggestion_bytes,
        row.rt,
        row.rendered,
      );
      analysis_audio_bytes = addOptionalJsonBytes(
        analysis_audio_bytes,
        row.at,
        row.audio,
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
