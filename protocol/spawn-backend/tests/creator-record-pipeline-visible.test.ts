import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlLike } from "../src/common";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";

function makeRecords() {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      if (stmt.columns().length > 0) return stmt.all(...(params as never[])) as T[];
      stmt.run(...(params as never[]));
      return [] as T[];
    },
  };
  return { db, records: new CreatorPipelineRecords(sql, { owner_id: "owner-1", project_id: "proj-1" }) };
}

describe("creator pipeline record pipeline_id visibility", () => {
  it("accepts a visible pipeline_id", () => {
    const { db, records } = makeRecords();
    try {
      expect(() => records.put("run", "room-1", "r1", { run: { pipeline_id: "pipe-1" } })).not.toThrow();
      expect(() => records.put("run", "room-1", "r2", { run: { pipeline_id: "pipe\u0301" } })).not.toThrow();
    } finally { db.close(); }
  });
  it("rejects a pipeline_id of only control or format characters", () => {
    const { db, records } = makeRecords();
    try {
      for (const blank of ["\u0007", "\uFFF9", "\u{13430}", "\u0600", "\u06DD", "\u0301", "\u20E3"]) {
        expect(() => records.put("run", "room-1", "r-blank", { run: { pipeline_id: blank } }))
          .toThrow(expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }));
      }
    } finally { db.close(); }
  });
});
