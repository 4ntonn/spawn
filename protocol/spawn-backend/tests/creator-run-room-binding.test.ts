import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";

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

const scope = { owner_id: "owner-1", project_id: "proj-1" };
const invalid = expect.objectContaining({
  code: "CREATOR_RECORD_INVALID",
  status: 422,
});

describe("creator run room binding", () => {
  it("rejects a run whose body room_id is not its storage room in put()", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      // The continuation reader fails closed when a stored body names a
      // different room than its schedule row, so admitting this body would
      // schedule a poison row that blocks the whole due batch.
      expect(() =>
        records.put("run", "room-1", "r1", {
          run: {
            run_id: "r1",
            room_id: "room-other",
            pipeline_id: "pipe-1",
            automation: { state: "ready", next_attempt_at: 2_000_000_000 },
          },
        }),
      ).toThrow(invalid);
      expect(records.count("run", "room-1")).toBe(0);
      const continuations = db
        .prepare("SELECT COUNT(*) AS n FROM creator_run_continuations")
        .get() as { n: number };
      expect(continuations.n).toBe(0);
      const index = db
        .prepare("SELECT COUNT(*) AS n FROM creator_run_index")
        .get() as { n: number };
      expect(index.n).toBe(0);
    } finally {
      db.close();
    }
  });

  it("rejects a mismatched room_id in archive() and keeps the live record", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      const stored = {
        run: { run_id: "r1", room_id: "room-1", pipeline_id: "pipe-1" },
      };
      records.put("run", "room-1", "r1", stored);
      expect(() =>
        records.archive(
          "run",
          "room-1",
          "r1",
          { run: { run_id: "r1", room_id: "room-other", pipeline_id: "pipe-1" } },
          "2026-12-01T00:00:00.000Z",
        ),
      ).toThrow(invalid);
      expect(records.read("run", "room-1", "r1")).toEqual(stored);
    } finally {
      db.close();
    }
  });

  it("accepts a matching room_id and a legacy body without one", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      const matching = {
        run: { run_id: "r1", room_id: "room-1", pipeline_id: "pipe-1" },
      };
      records.put("run", "room-1", "r1", matching);
      expect(records.read("run", "room-1", "r1")).toEqual(matching);
      const legacy = { run: { run_id: "r2", pipeline_id: "pipe-1" } };
      records.put("run", "room-1", "r2", legacy);
      expect(records.read("run", "room-1", "r2")).toEqual(legacy);
    } finally {
      db.close();
    }
  });
});
