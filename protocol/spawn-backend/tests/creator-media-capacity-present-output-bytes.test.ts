import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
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

describe("creator-media-capacity present output/audio bytes", () => {
  it("fails closed when a present clip output has missing, null or zero bytes instead of counting 0", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clips(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      for (const bad of [
        { clip: { output: {} } },
        { clip: { output: { bytes: null } } },
        { clip: { output: { bytes: 0 } } },
      ]) {
        db.exec("DELETE FROM creator_clips");
        db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
          "o1",
          "p1",
          JSON.stringify(bad),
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

  it("fails closed when a present analysis audio has missing, null or zero bytes instead of counting 0", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_analyses(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      for (const bad of [
        { analysis: { audio: {} } },
        { analysis: { audio: { bytes: null } } },
        { analysis: { audio: { bytes: 0 } } },
      ]) {
        db.exec("DELETE FROM creator_analyses");
        db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run(
          "o1",
          "p1",
          JSON.stringify(bad),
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

  it("still counts absent or null output/audio as 0 and positive bytes normally", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_clips(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE creator_analyses(owner TEXT NOT NULL, project TEXT NOT NULL, body TEXT NOT NULL)",
      );
      for (const body of [
        { clip: {} },
        { clip: { output: null } },
        {},
      ]) {
        db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
          "o1",
          "p1",
          JSON.stringify(body),
        );
      }
      db.prepare("INSERT INTO creator_clips VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ clip: { output: { bytes: 500 } } }),
      );
      for (const body of [{ analysis: {} }, { analysis: { audio: null } }]) {
        db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run(
          "o1",
          "p1",
          JSON.stringify(body),
        );
      }
      db.prepare("INSERT INTO creator_analyses VALUES(?,?,?)").run(
        "o1",
        "p1",
        JSON.stringify({ analysis: { audio: { bytes: 600 } } }),
      );
      const usage = creatorMediaUsage(sql, "o1", "p1");
      expect(usage.clip_bytes).toBe(500);
      expect(usage.analysis_audio_bytes).toBe(600);
      expect(usage.used_bytes).toBe(1100);
    } finally {
      db.close();
    }
  });
});
