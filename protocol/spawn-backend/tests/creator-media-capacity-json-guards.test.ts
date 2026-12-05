import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { hash, type SqlLike } from "../src/common";
import { creatorMediaUsage } from "../src/core/creator-media-capacity";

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

describe("creator-media-capacity corrupt structure and duplicate-key guards", () => {
  it("fails closed with CREATOR_MEDIA_STORAGE_CORRUPT when creator_sources.retirement is non-object (null, string, array)", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_sources(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL, body_hash TEXT NOT NULL)",
      );
      for (const badRetirement of [null, "removed", 123, ["pending"]]) {
        db.exec("DELETE FROM creator_sources");
        const rec = {
          source: { descriptor: { bytes: 1024 } },
          retirement: badRetirement,
        };
        db.prepare("INSERT INTO creator_sources VALUES(?,?,?,?)").run(
          "o1",
          "p1",
          JSON.stringify(rec),
          hash(rec),
        );
        expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
          expect.objectContaining({
            code: "CREATOR_MEDIA_STORAGE_CORRUPT",
            status: 500,
          }),
        );
      }
    } finally {
      db.close();
    }
  });

  it("fails closed when intermediate clip/output or analysis/audio containers are corrupt non-objects instead of counting 0", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clips(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_analyses(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );

      for (const badClip of [
        JSON.stringify({ clip: "corrupt" }),
        JSON.stringify({ clip: { output: [] } }),
      ]) {
        db.exec("DELETE FROM creator_clips");
        db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run("o1", "p1", badClip);
        expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
          expect.objectContaining({
            code: "CREATOR_MEDIA_STORAGE_CORRUPT",
            status: 500,
          }),
        );
      }

      db.exec("DELETE FROM creator_clips");
      for (const badAnalysis of [
        JSON.stringify({ analysis: 42 }),
        JSON.stringify({ analysis: { audio: "corrupt" } }),
      ]) {
        db.exec("DELETE FROM creator_analyses");
        db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run("o1", "p1", badAnalysis);
        expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
          expect.objectContaining({
            code: "CREATOR_MEDIA_STORAGE_CORRUPT",
            status: 500,
          }),
        );
      }
    } finally {
      db.close();
    }
  });

  it("fails closed with CREATOR_MEDIA_STORAGE_CORRUPT when stored JSON contains duplicate keys in either order", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clips(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_clip_suggestions(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );

      for (const badClip of [
        '{"clip":{"output":{"bytes":0,"bytes":500000000}}}',
        '{"clip":{"output":{"bytes":500000000,"bytes":0}}}',
        '{"clip":{"output":{"bytes":500000000,"\\u0062ytes":0}}}',
        '{"clip":{},"clip":{"output":{"bytes":1}}}',
      ]) {
        db.exec("DELETE FROM creator_clips");
        db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
          "o1",
          "p1",
          badClip,
        );
        expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
          expect.objectContaining({
            code: "CREATOR_MEDIA_STORAGE_CORRUPT",
            status: 500,
          }),
        );
      }

      db.exec("DELETE FROM creator_clips");
      for (const badSuggestion of [
        '{"rendered_bytes":0,"rendered_bytes":123456}',
        '{"rendered_bytes":500000000,"rendered_bytes":0}',
      ]) {
        db.exec("DELETE FROM creator_clip_suggestions");
        db.prepare("INSERT INTO creator_clip_suggestions VALUES(?,?,?)").run(
          "o1",
          "p1",
          badSuggestion,
        );
        expect(() => creatorMediaUsage(sql, "o1", "p1")).toThrow(
          expect.objectContaining({
            code: "CREATOR_MEDIA_STORAGE_CORRUPT",
            status: 500,
          }),
        );
      }
    } finally {
      db.close();
    }
  });
});
