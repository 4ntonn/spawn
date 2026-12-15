import assert from "node:assert/strict";
import { it } from "vitest";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";
import { TestSql } from "./sql";

// An oversized record body exceeds the canonical-JSON budget inside
// hash(). That must surface as the store's typed CREATOR_RECORD_INVALID
// (422), not a raw TypeError from the canonical encoder.
it("rejects an oversized record with CREATOR_RECORD_INVALID, not a raw TypeError", () => {
  const sql = new TestSql();
  try {
    const records = new CreatorPipelineRecords(sql, {
      owner_id: "owner-a",
      project_id: "project-a",
    });
    assert.throws(
      () =>
        records.put("run", "room-a", "run-1", {
          run: { run_id: "run-1", pipeline_id: "pipeline-a" },
          text: "x".repeat(5_000_000),
        }),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "CREATOR_RECORD_INVALID",
    );
    // Nothing was stored for the rejected record.
    assert.throws(
      () => records.read("run", "room-a", "run-1"),
      (error: unknown) =>
        error instanceof Error &&
        (error as { code?: string }).code === "NOT_FOUND",
    );
  } finally { sql.db.close(); }
});
