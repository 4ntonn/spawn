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
      expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(DomainError);
      try {
        creatorMediaUsage(sql, "o1", "p1");
      } catch (err) {
        expect(err).toBeInstanceOf(DomainError);
        expect((err as DomainError).code).toBe("CREATOR_SOURCE_RECORD_CORRUPT");
        expect((err as DomainError).status).toBe(500);
      }

      db.exec("DELETE FROM creator_sources");
      const nullBody = "null";
      db.prepare("INSERT INTO creator_sources VALUES(?,?,?,?)").run(
        "o1",
        "p1",
        nullBody,
        hash(null),
      );
      try {
        creatorMediaUsage(sql, "o1", "p1");
        expect.unreachable();
      } catch (err) {
        expect(err).toBeInstanceOf(DomainError);
        expect((err as DomainError).code).toBe("CREATOR_SOURCE_RECORD_CORRUPT");
        expect((err as DomainError).status).toBe(500);
      }
    } finally {
      db.close();
    }
  });

  it("rejects negative reserved_bytes in creator_source_imports instead of canceling positive usage", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_source_imports(owner TEXT NOT NULL, project TEXT NOT NULL, reserved_bytes INTEGER NOT NULL)",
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
    } finally {
      db.close();
    }
  });

  it("rejects negative or non-integer per-row bytes in creator_clips and creator_analyses", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clips(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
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
    } finally {
      db.close();
    }
  });

  it("rejects negative or string bytes in creator_clip_suggestions while allowing omitted optional fields", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clip_suggestions(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO creator_clip_suggestions VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ rendered_bytes: 1000 }),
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
});
