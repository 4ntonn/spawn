import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DomainError, hash, type SqlLike } from "../src/common";
import {
  CREATOR_MEDIA_STORAGE_BYTES,
  assertCreatorMediaCapacity,
  creatorMediaUsage,
} from "../src/core/creator-media-capacity";

function makeDb(): { db: DatabaseSync; sql: SqlLike } {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      if (stmt.columns().length > 0) {
        return stmt.all(...(params as never[])) as T[];
      }
      stmt.run(...(params as never[]));
      return [] as T[];
    },
  };
  return { db, sql };
}

describe("creator-media-capacity guards", () => {
  it("maps corrupt JSON or non-object creator_sources rows to CREATOR_SOURCE_RECORD_CORRUPT", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_sources(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL, body_hash TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO creator_sources VALUES(?,?,?,?)").run(
        "o1",
        "p1",
        "{not-json",
        "sha256:0",
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({
          code: "CREATOR_SOURCE_RECORD_CORRUPT",
          status: 500,
        }),
      );

      db.exec("DELETE FROM creator_sources");
      db.prepare("INSERT INTO creator_sources VALUES(?,?,?,?)").run(
        "o1",
        "p1",
        "null",
        hash(null),
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({
          code: "CREATOR_SOURCE_RECORD_CORRUPT",
          status: 500,
        }),
      );
    } finally {
      db.close();
    }
  });

  it("rejects negative reserved_bytes in creator_source_imports instead of canceling positive usage", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_source_imports(owner TEXT NOT NULL, project TEXT NOT NULL, reserved_bytes INTEGER)",
      );
      db.prepare("INSERT INTO creator_source_imports VALUES(?,?,?)").run(
        "o1",
        "p1",
        CREATOR_MEDIA_STORAGE_BYTES,
      );
      db.prepare("INSERT INTO creator_source_imports VALUES(?,?,?)").run(
        "o1",
        "p1",
        -500_000_000,
      );

      let caught: unknown;
      try {
        assertCreatorMediaCapacity(sql, "o1", "p1", 1024);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("CREATOR_MEDIA_STORAGE_CORRUPT");
      expect((caught as DomainError).status).toBe(500);

      // NULL reserved_bytes continues to count as 0
      db.exec("DELETE FROM creator_source_imports");
      db.prepare("INSERT INTO creator_source_imports VALUES(?,?,?)").run("o1", "p1", null);
      expect(creatorMediaUsage(sql, "o1", "p1").source_bytes).toBe(0);
    } finally {
      db.close();
    }
  });

  it("rejects negative, boolean, float, or corrupt per-row bytes in creator_clips and creator_analyses", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clips(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_analyses(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );

      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ clip: { output: { bytes: 900_000_000 } } }),
      );
      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ clip: { output: { bytes: -800_000_000 } } }),
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );

      db.exec("DELETE FROM creator_clips");
      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ clip: { output: { bytes: 1.5 } } }),
      );
      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ clip: { output: { bytes: 1.5 } } }),
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );

      db.exec("DELETE FROM creator_clips");
      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run("o1", "p1", "{bad-json");
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );

      db.exec("DELETE FROM creator_clips");
      // creator_analyses: negative cancellation, boolean coercion, and corrupt JSON
      db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ analysis: { audio: { bytes: 500_000 } } }),
      );
      db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ analysis: { audio: { bytes: -400_000 } } }),
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );

      db.exec("DELETE FROM creator_analyses");
      db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ analysis: { audio: { bytes: true } } }),
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );

      db.exec("DELETE FROM creator_analyses");
      db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run("o1", "p1", "{bad");
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );
    } finally {
      db.close();
    }
  });

  it("rejects negative, boolean, or string bytes in creator_clip_suggestions while allowing omitted/null optional fields", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clip_suggestions(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO creator_clip_suggestions VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ rendered_bytes: 1000, audio_reserved_bytes: null }),
      );
      expect(creatorMediaUsage(sql, "o1", "p1").used_bytes).toBe(1000);

      db.prepare("INSERT INTO creator_clip_suggestions VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ rendered_bytes: -500, audio_reserved_bytes: "200" }),
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );
    } finally {
      db.close();
    }
  });

  it("computes exact breakdown across all five tables and rejects safe-integer overflow", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_sources(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL, body_hash TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_source_imports(owner TEXT NOT NULL, project TEXT NOT NULL, reserved_bytes INTEGER NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_clips(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_analyses(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_clip_suggestions(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );

      const activeSrc = { source: { descriptor: { bytes: 100 } } };
      const pendingSrc = { source: { descriptor: { bytes: 200 } }, retirement: { state: "pending" } };
      const removedSrc = { source: { descriptor: { bytes: 300 } }, retirement: { state: "removed" } };
      for (const rec of [activeSrc, pendingSrc, removedSrc]) {
        db.prepare("INSERT INTO creator_sources VALUES(?,?,?,?)").run(
          "o1",
          "p1",
          JSON.stringify(rec),
          hash(rec),
        );
      }
      db.prepare("INSERT INTO creator_source_imports VALUES(?,?,?)").run("o1", "p1", 400);
      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ clip: { output: { bytes: 500 } } }),
      );
      db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ analysis: { audio: { bytes: 600 } } }),
      );
      db.prepare("INSERT INTO creator_clip_suggestions VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ rendered_bytes: 700, audio_reserved_bytes: 800 }),
      );

      expect(creatorMediaUsage(sql, "o1", "p1")).toEqual({
        used_bytes: 3300,
        limit_bytes: CREATOR_MEDIA_STORAGE_BYTES,
        source_bytes: 700,
        // 500 of clip output plus the suggestion's 700 rendered bytes:
        // the breakdown sums to used_bytes.
        clip_bytes: 1200,
        analysis_audio_bytes: 1400,
        pending_cleanup_bytes: 200,
      });

      // Safe-integer overflow across rows must throw CREATOR_MEDIA_STORAGE_CORRUPT
      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ clip: { output: { bytes: Number.MAX_SAFE_INTEGER } } }),
      );
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
        expect.objectContaining({ code: "CREATOR_MEDIA_STORAGE_CORRUPT", status: 500 }),
      );
    } finally {
      db.close();
    }
  });
});
