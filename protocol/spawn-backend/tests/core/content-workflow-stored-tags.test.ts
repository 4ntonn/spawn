import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { hash, type SqlLike } from "../../src/common";
import { ContentWorkflowRecords } from "../../src/core/content-workflow-records";
import { contentWorkflowEntry } from "../../../src/api/contentWorkflowSchemas";

// Rows written byte for byte by ContentWorkflowRecords.add/addEvaluation at
// 081eccc58 (the parent of #773), when a repeated tag was still accepted:
// an exact repeat, repeats that differ only by padding, and eight
// identical 32-character tags (the old count and length limits).
const scope = { owner_id: "fixture-owner", project_id: "fixture-project" };
const room = "fixture-room";
const stored = [
  {"kind": "workflow", "id": "tagged", "workflow": "tagged", "body": "{\"record_version\":1,\"workflow_id\":\"tagged\",\"room_id\":\"fixture-room\",\"name\":\"Fixture procedure\",\"summary\":\"Synthetic local assessment\",\"tags\":[\"promo\",\"promo\"],\"definition\":{\"version\":1,\"name\":\"Fixture crop\",\"preset_id\":null,\"sources\":[{\"source_id\":\"source\",\"name\":\"Synthetic source\",\"fingerprint\":\"307ba2327dc3a163ca274a1a10dfb8eac505c20befabe1303222ce9e3966d4bd\",\"bytes\":26,\"duration_ms\":1000,\"mime_type\":\"video/mp4\"}],\"nodes\":[{\"node_id\":\"node\",\"kind\":\"render_clip\",\"source\":{\"kind\":\"local\",\"source_id\":\"source\"},\"in_ms\":0,\"out_ms\":1000,\"aspect\":\"9:16\",\"crop\":{\"x\":0,\"y\":0,\"width\":1,\"height\":1},\"captions\":[],\"audio\":\"muted\"}]},\"definition_hash\":\"sha256:6f955bccbd54290d4bf629329c3d6d8c88f7767a00787d7ad28d7f97911d37e8\",\"source\":{\"run_id\":\"run\",\"pipeline_id\":\"pipeline\",\"run_revision\":1,\"review_id\":\"review\",\"review_hash\":\"sha256:8b6bd479b4f7d5550e607760f1b9c7c548604846e943dec4a62f4ad9f9cab344\",\"run_updated_at\":\"2027-01-15T08:00:00.000Z\",\"outputs\":[{\"node_id\":\"node\",\"kind\":\"browser_reported_local\",\"sha256\":\"sha256:d3bcb8f366f27a6b89e059b6ee4ae208f4e5a69a5ab0ba9359ff7fa3067cd2e6\"}]},\"created_at\":\"2027-01-15T08:00:00.000Z\"}", "body_hash": "sha256:b8ee1bd8f3828c099ac25ae05de673191f51084030287ba3f7ca654943baa79f"},
  {"kind": "evaluation", "id": "evaluation", "workflow": "tagged", "body": "{\"evaluation_id\":\"evaluation\",\"workflow_id\":\"tagged\",\"room_id\":\"fixture-room\",\"run_id\":\"run\",\"run_revision\":1,\"definition_hash\":\"sha256:6f955bccbd54290d4bf629329c3d6d8c88f7767a00787d7ad28d7f97911d37e8\",\"rubric_version\":\"content-quality-v1\",\"scores\":{\"brief_adherence\":3,\"visual_quality\":3,\"continuity\":3,\"technical_delivery\":3,\"reusability\":3},\"notes\":\"Synthetic manual review\",\"result\":\"manual_pass\",\"reviewer\":{\"kind\":\"owner\",\"owner_id\":\"fixture-owner\"},\"evidence_class\":\"server_recorded_run_with_manual_review\",\"source\":{\"run_id\":\"run\",\"pipeline_id\":\"pipeline\",\"run_revision\":1,\"review_id\":\"review\",\"review_hash\":\"sha256:8b6bd479b4f7d5550e607760f1b9c7c548604846e943dec4a62f4ad9f9cab344\",\"run_updated_at\":\"2027-01-15T08:00:00.000Z\",\"outputs\":[{\"node_id\":\"node\",\"kind\":\"browser_reported_local\",\"sha256\":\"sha256:d3bcb8f366f27a6b89e059b6ee4ae208f4e5a69a5ab0ba9359ff7fa3067cd2e6\"}]},\"created_at\":\"2027-01-15T08:00:00.000Z\"}", "body_hash": "sha256:a3dce89676f24f7421bcc89bbe71a9dc2fc91ff35670eecf436519a74c5c5668"},
  {"kind": "workflow", "id": "other", "workflow": "other", "body": "{\"record_version\":1,\"workflow_id\":\"other\",\"room_id\":\"fixture-room\",\"name\":\"Fixture procedure\",\"summary\":\"Synthetic local assessment\",\"tags\":[\"promo\",\"launch\"],\"definition\":{\"version\":1,\"name\":\"Fixture crop\",\"preset_id\":null,\"sources\":[{\"source_id\":\"source\",\"name\":\"Synthetic source\",\"fingerprint\":\"307ba2327dc3a163ca274a1a10dfb8eac505c20befabe1303222ce9e3966d4bd\",\"bytes\":26,\"duration_ms\":1000,\"mime_type\":\"video/mp4\"}],\"nodes\":[{\"node_id\":\"node\",\"kind\":\"render_clip\",\"source\":{\"kind\":\"local\",\"source_id\":\"source\"},\"in_ms\":0,\"out_ms\":1000,\"aspect\":\"9:16\",\"crop\":{\"x\":0,\"y\":0,\"width\":1,\"height\":1},\"captions\":[],\"audio\":\"muted\"}]},\"definition_hash\":\"sha256:6f955bccbd54290d4bf629329c3d6d8c88f7767a00787d7ad28d7f97911d37e8\",\"source\":{\"run_id\":\"run\",\"pipeline_id\":\"pipeline\",\"run_revision\":1,\"review_id\":\"review\",\"review_hash\":\"sha256:8b6bd479b4f7d5550e607760f1b9c7c548604846e943dec4a62f4ad9f9cab344\",\"run_updated_at\":\"2027-01-15T08:00:00.000Z\",\"outputs\":[{\"node_id\":\"node\",\"kind\":\"browser_reported_local\",\"sha256\":\"sha256:d3bcb8f366f27a6b89e059b6ee4ae208f4e5a69a5ab0ba9359ff7fa3067cd2e6\"}]},\"created_at\":\"2027-01-15T08:00:00.000Z\"}", "body_hash": "sha256:14e953c56cb4ef50c825369d178c1f5d7b5f4757ccd5011330b4e37e3f783d7d"},
  {"kind": "workflow", "id": "padded", "workflow": "padded", "body": "{\"record_version\":1,\"workflow_id\":\"padded\",\"room_id\":\"fixture-room\",\"name\":\"Fixture procedure\",\"summary\":\"Synthetic local assessment\",\"tags\":[\" promo \",\"promo\",\"promo\\t\"],\"definition\":{\"version\":1,\"name\":\"Fixture crop\",\"preset_id\":null,\"sources\":[{\"source_id\":\"source\",\"name\":\"Synthetic source\",\"fingerprint\":\"307ba2327dc3a163ca274a1a10dfb8eac505c20befabe1303222ce9e3966d4bd\",\"bytes\":26,\"duration_ms\":1000,\"mime_type\":\"video/mp4\"}],\"nodes\":[{\"node_id\":\"node\",\"kind\":\"render_clip\",\"source\":{\"kind\":\"local\",\"source_id\":\"source\"},\"in_ms\":0,\"out_ms\":1000,\"aspect\":\"9:16\",\"crop\":{\"x\":0,\"y\":0,\"width\":1,\"height\":1},\"captions\":[],\"audio\":\"muted\"}]},\"definition_hash\":\"sha256:6f955bccbd54290d4bf629329c3d6d8c88f7767a00787d7ad28d7f97911d37e8\",\"source\":{\"run_id\":\"run\",\"pipeline_id\":\"pipeline\",\"run_revision\":1,\"review_id\":\"review\",\"review_hash\":\"sha256:8b6bd479b4f7d5550e607760f1b9c7c548604846e943dec4a62f4ad9f9cab344\",\"run_updated_at\":\"2027-01-15T08:00:00.000Z\",\"outputs\":[{\"node_id\":\"node\",\"kind\":\"browser_reported_local\",\"sha256\":\"sha256:d3bcb8f366f27a6b89e059b6ee4ae208f4e5a69a5ab0ba9359ff7fa3067cd2e6\"}]},\"created_at\":\"2027-01-15T08:00:00.000Z\"}", "body_hash": "sha256:3b8a67aff76c1c51d1fbb39c80b8e1dd8afd305f2c7906bda2f7630f06777f95"},
  {"kind": "workflow", "id": "full", "workflow": "full", "body": "{\"record_version\":1,\"workflow_id\":\"full\",\"room_id\":\"fixture-room\",\"name\":\"Fixture procedure\",\"summary\":\"Synthetic local assessment\",\"tags\":[\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\",\"xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\"],\"definition\":{\"version\":1,\"name\":\"Fixture crop\",\"preset_id\":null,\"sources\":[{\"source_id\":\"source\",\"name\":\"Synthetic source\",\"fingerprint\":\"307ba2327dc3a163ca274a1a10dfb8eac505c20befabe1303222ce9e3966d4bd\",\"bytes\":26,\"duration_ms\":1000,\"mime_type\":\"video/mp4\"}],\"nodes\":[{\"node_id\":\"node\",\"kind\":\"render_clip\",\"source\":{\"kind\":\"local\",\"source_id\":\"source\"},\"in_ms\":0,\"out_ms\":1000,\"aspect\":\"9:16\",\"crop\":{\"x\":0,\"y\":0,\"width\":1,\"height\":1},\"captions\":[],\"audio\":\"muted\"}]},\"definition_hash\":\"sha256:6f955bccbd54290d4bf629329c3d6d8c88f7767a00787d7ad28d7f97911d37e8\",\"source\":{\"run_id\":\"run\",\"pipeline_id\":\"pipeline\",\"run_revision\":1,\"review_id\":\"review\",\"review_hash\":\"sha256:8b6bd479b4f7d5550e607760f1b9c7c548604846e943dec4a62f4ad9f9cab344\",\"run_updated_at\":\"2027-01-15T08:00:00.000Z\",\"outputs\":[{\"node_id\":\"node\",\"kind\":\"browser_reported_local\",\"sha256\":\"sha256:d3bcb8f366f27a6b89e059b6ee4ae208f4e5a69a5ab0ba9359ff7fa3067cd2e6\"}]},\"created_at\":\"2027-01-15T08:00:00.000Z\"}", "body_hash": "sha256:f5fad7f793d61c1b0f8dfc71372105d798d433ba5963b117f2eb6f80940819c4"},
];
const dbs: DatabaseSync[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function store() {
  const db = new DatabaseSync(":memory:");
  dbs.push(db);
  const sql: SqlLike = {
    exec<T>(query: string, ...args: unknown[]): T[] {
      const statement = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) return statement.all(...args as SQLInputValue[]) as T[];
      statement.run(...args as SQLInputValue[]);
      return [];
    },
  };
  const knowledge = new ContentWorkflowRecords(sql, scope);
  for (const row of stored)
    db.prepare("INSERT INTO content_workflow_records(kind,id,owner,project,room,workflow,body,body_hash) VALUES(?,?,?,?,?,?,?,?)")
      .run(row.kind, row.id, scope.owner_id, scope.project_id, room, row.workflow, row.body, row.body_hash);
  return knowledge;
}
const tagged = JSON.parse(stored[0]!.body);

describe("ContentWorkflowRecords workflows stored before the repeated-tag rule", () => {
  it("keeps a stored workflow with a repeated tag readable, with its tags unchanged", () => {
    const knowledge = store();
    expect(knowledge.get(room, "tagged")).toEqual(tagged);
    expect(knowledge.list(room).map((entry) => [entry.workflow_id, entry.tags])).toEqual([
      ["full", Array(8).fill("x".repeat(32))],
      ["padded", [" promo ", "promo", "promo\t"]],
      ["other", ["promo", "launch"]],
      ["tagged", ["promo", "promo"]],
    ]);
    expect(knowledge.evaluations(room, "tagged").map((item) => item.evaluation_id)).toEqual(["evaluation"]);
  });

  it("answers a replay of each stored workflow as read, with the stored hash", () => {
    const knowledge = store();
    for (const row of stored.filter((item) => item.kind === "workflow")) {
      const read = knowledge.get(room, row.id);
      expect(hash(read)).toBe(row.body_hash);
      expect(() => knowledge.add(read)).not.toThrow();
    }
    expect(knowledge.list(room)).toHaveLength(4);
  });

  it("answers a replay of the stored workflow and still refuses a new repeated tag", () => {
    const knowledge = store();
    expect(() => knowledge.add(structuredClone(tagged))).not.toThrow();
    const fresh = { ...tagged, workflow_id: "fresh" };
    expect(contentWorkflowEntry.safeParse(fresh).success).toBe(false);
    expect(() => knowledge.add(fresh)).toThrowError(
      expect.objectContaining({ code: "CONTENT_WORKFLOW_RECORD_INVALID", status: 422 }),
    );
    expect(knowledge.list(room)).toHaveLength(4);
  });
});
