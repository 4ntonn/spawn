import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { hash, type SqlLike } from "../../src/common";
import { ContentWorkflowRecords } from "../../src/core/content-workflow-records";
import { contentWorkflowEvaluation } from "../../../src/api/contentWorkflowSchemas";

// Rows written byte for byte before 02ec19f (2026-11-20), when
// contentWorkflowEvaluation was only .strict() and a manual_pass with a
// failing rubric dimension could still be stored: the same fixture
// workflow as content-workflow-stored-tags.test.ts, plus a manual_pass
// evaluation whose brief_adherence is 2.
const scope = { owner_id: "fixture-owner", project_id: "fixture-project" };
const room = "fixture-room";
const workflowBody =
  '{"record_version":1,"workflow_id":"tagged","room_id":"fixture-room","name":"Fixture procedure","summary":"Synthetic local assessment","tags":["promo","launch"],"definition":{"version":1,"name":"Fixture crop","preset_id":null,"sources":[{"source_id":"source","name":"Synthetic source","fingerprint":"307ba2327dc3a163ca274a1a10dfb8eac505c20befabe1303222ce9e3966d4bd","bytes":26,"duration_ms":1000,"mime_type":"video/mp4"}],"nodes":[{"node_id":"node","kind":"render_clip","source":{"kind":"local","source_id":"source"},"in_ms":0,"out_ms":1000,"aspect":"9:16","crop":{"x":0,"y":0,"width":1,"height":1},"captions":[],"audio":"muted"}]},"definition_hash":"sha256:6f955bccbd54290d4bf629329c3d6d8c88f7767a00787d7ad28d7f97911d37e8","source":{"run_id":"run","pipeline_id":"pipeline","run_revision":1,"review_id":"review","review_hash":"sha256:8b6bd479b4f7d5550e607760f1b9c7c548604846e943dec4a62f4ad9f9cab344","run_updated_at":"2027-01-15T08:00:00.000Z","outputs":[{"node_id":"node","kind":"browser_reported_local","sha256":"sha256:d3bcb8f366f27a6b89e059b6ee4ae208f4e5a69a5ab0ba9359ff7fa3067cd2e6"}]},"created_at":"2027-01-15T08:00:00.000Z"}';
const legacyEvaluationBody =
  '{"evaluation_id":"legacy-evaluation","workflow_id":"tagged","room_id":"fixture-room","run_id":"run","run_revision":1,"definition_hash":"sha256:6f955bccbd54290d4bf629329c3d6d8c88f7767a00787d7ad28d7f97911d37e8","rubric_version":"content-quality-v1","scores":{"brief_adherence":2,"visual_quality":3,"continuity":3,"technical_delivery":3,"reusability":3},"notes":"Synthetic manual review","result":"manual_pass","reviewer":{"kind":"owner","owner_id":"fixture-owner"},"evidence_class":"server_recorded_run_with_manual_review","source":{"run_id":"run","pipeline_id":"pipeline","run_revision":1,"review_id":"review","review_hash":"sha256:8b6bd479b4f7d5550e607760f1b9c7c548604846e943dec4a62f4ad9f9cab344","run_updated_at":"2027-01-15T08:00:00.000Z","outputs":[{"node_id":"node","kind":"browser_reported_local","sha256":"sha256:d3bcb8f366f27a6b89e059b6ee4ae208f4e5a69a5ab0ba9359ff7fa3067cd2e6"}]},"created_at":"2027-01-15T08:00:00.000Z"}';
const legacyEvaluation = JSON.parse(legacyEvaluationBody);

const dbs: DatabaseSync[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function store(withLegacyEvaluation: boolean, evaluationBody: string = legacyEvaluationBody) {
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
  db.prepare("INSERT INTO content_workflow_records(kind,id,owner,project,room,workflow,body,body_hash) VALUES(?,?,?,?,?,?,?,?)")
    .run("workflow", "tagged", scope.owner_id, scope.project_id, room, "tagged", workflowBody, hash(JSON.parse(workflowBody)));
  if (withLegacyEvaluation)
    db.prepare("INSERT INTO content_workflow_records(kind,id,owner,project,room,workflow,body,body_hash) VALUES(?,?,?,?,?,?,?,?)")
      .run("evaluation", "legacy-evaluation", scope.owner_id, scope.project_id, room, "tagged", evaluationBody, hash(JSON.parse(evaluationBody)));
  return knowledge;
}

describe("ContentWorkflowRecords evaluations stored before the manual_pass rubric rule", () => {
  it("keeps a stored manual_pass with one failing dimension readable, byte for byte", () => {
    const knowledge = store(true);
    const found = knowledge.evaluations(room, "tagged");
    expect(found).toHaveLength(1);
    expect(found[0]).toEqual(legacyEvaluation);
    expect(hash(found[0])).toBe(hash(legacyEvaluation));
  });

  it("keeps padded notes byte for byte so a read evaluation replays", () => {
    const padded = { ...legacyEvaluation, notes: "  Reviewed  " };
    const knowledge = store(true, JSON.stringify(padded));
    const [found] = knowledge.evaluations(room, "tagged");
    expect(found.notes).toBe("  Reviewed  ");
    expect(hash(found)).toBe(hash(padded));
    expect(() => knowledge.addEvaluation(padded)).not.toThrow();
    expect(() => knowledge.addEvaluation(found)).not.toThrow();
  });

  it("still refuses a new manual_pass with a failing dimension", () => {
    const knowledge = store(false);
    const fresh = { ...legacyEvaluation, evaluation_id: "fresh-evaluation" };
    expect(contentWorkflowEvaluation.safeParse(fresh).success).toBe(false);
    expect(() => knowledge.addEvaluation(fresh)).toThrowError(
      expect.objectContaining({ code: "CONTENT_WORKFLOW_RECORD_INVALID", status: 422 }),
    );
    expect(knowledge.evaluations(room, "tagged")).toHaveLength(0);
  });

  it("still accepts a new needs_revision with the same failing dimension", () => {
    const knowledge = store(false);
    const revised = { ...legacyEvaluation, evaluation_id: "fresh-revision", result: "needs_revision" };
    expect(contentWorkflowEvaluation.safeParse(revised).success).toBe(true);
    knowledge.addEvaluation(contentWorkflowEvaluation.parse(revised));
    expect(knowledge.evaluations(room, "tagged").map((item) => item.evaluation_id)).toEqual(["fresh-revision"]);
  });
});
