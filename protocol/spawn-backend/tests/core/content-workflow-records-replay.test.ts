import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash, type SqlLike } from "../../src/common";
import { ContentWorkflowRecords } from "../../src/core/content-workflow-records";
import { creatorBytesDigest } from "../../src/core/creator-media-policy";
import { creatorDefinition } from "../../../src/api/creatorPipelineSchemas";
import {
  CONTENT_WORKFLOW_LIMITS,
  contentWorkflowEntry,
  contentWorkflowEvaluation,
} from "../../../src/api/contentWorkflowSchemas";

const scope = { owner_id: "fixture-owner", project_id: "fixture-project" };
const room = "fixture-room", now = 1_800_000_000_000;
const work: { directory: string; db: DatabaseSync }[] = [];
afterEach(() => {
  for (const item of work.splice(0)) {
    item.db.close();
    rmSync(item.directory, { recursive: true, force: true });
  }
});
function store() {
  const directory = mkdtempSync(join(tmpdir(), "content-workflow-replay-"));
  const db = new DatabaseSync(join(directory, "local.sqlite"));
  work.push({ directory, db });
  const sql: SqlLike = {
    exec<T>(query: string, ...args: unknown[]): T[] {
      const statement = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query)) return statement.all(...args as SQLInputValue[]) as T[];
      statement.run(...args as SQLInputValue[]);
      return [];
    },
  };
  const atomic = <T>(fn: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); db.exec("COMMIT"); return result; }
    catch (error) { db.exec("ROLLBACK"); throw error; }
  };
  return { atomic, db, knowledge: new ContentWorkflowRecords(sql, scope) };
}
// The same synthetic workflow and evaluation as content-continuation-local.test.ts.
function library(workflowId = "procedure") {
  const sourceBytes = new TextEncoder().encode("synthetic permitted source");
  const definition = creatorDefinition.parse({ version: 1, name: "Fixture crop", preset_id: null,
    sources: [{ source_id: "source", name: "Synthetic source", fingerprint: creatorBytesDigest(sourceBytes), bytes: sourceBytes.length, duration_ms: 1000, mime_type: "video/mp4" }],
    nodes: [{ node_id: "node", kind: "render_clip", source: { kind: "local", source_id: "source" }, in_ms: 0, out_ms: 1000, aspect: "9:16", crop: { x: 0, y: 0, width: 1, height: 1 }, captions: [], audio: "muted" }] });
  const source = { run_id: "run", pipeline_id: "pipeline", run_revision: 1, review_id: "review", review_hash: hash("fixture review"),
    run_updated_at: new Date(now).toISOString(), outputs: [{ node_id: "node", kind: "browser_reported_local", sha256: hash("synthetic held output") }] };
  const entry = contentWorkflowEntry.parse({ record_version: 1, workflow_id: workflowId, room_id: room, name: "Fixture procedure", summary: "Synthetic local assessment", tags: [], definition, definition_hash: hash(definition), source, created_at: new Date(now).toISOString() });
  const evaluation = (overrides: Record<string, unknown> = {}) => contentWorkflowEvaluation.parse({ evaluation_id: "evaluation", workflow_id: workflowId, room_id: room,
    run_id: "run", run_revision: 1, definition_hash: entry.definition_hash, rubric_version: "content-quality-v1",
    scores: { brief_adherence: 3, visual_quality: 3, continuity: 3, technical_delivery: 3, reusability: 3 }, notes: "Synthetic manual review",
    result: "manual_pass", reviewer: { kind: "owner", owner_id: scope.owner_id }, evidence_class: "server_recorded_run_with_manual_review", source, created_at: entry.created_at, ...overrides });
  return { entry, evaluation };
}
const conflict = expect.objectContaining({ code: "CONTENT_WORKFLOW_RECORD_CONFLICT", status: 409 });

describe("ContentWorkflowRecords replay of an existing ID", () => {
  it("answers a re-sent identical workflow or evaluation without a second row", () => {
    const local = store(), { entry, evaluation } = library(), passing = evaluation();
    local.atomic(() => { local.knowledge.add(entry); local.knowledge.addEvaluation(passing); });
    expect(() => local.atomic(() => local.knowledge.add(structuredClone(entry)))).not.toThrow();
    expect(() => local.atomic(() => local.knowledge.addEvaluation(structuredClone(passing)))).not.toThrow();
    expect(local.knowledge.list(room)).toEqual([entry]);
    expect(local.knowledge.evaluations(room, "procedure")).toEqual([passing]);
  });

  it("refuses changed content under an existing ID with a typed conflict and keeps the original", () => {
    const local = store(), { entry, evaluation } = library(), passing = evaluation();
    local.atomic(() => { local.knowledge.add(entry); local.knowledge.addEvaluation(passing); });
    expect(() => local.atomic(() => local.knowledge.add({ ...entry, name: "Changed" }))).toThrowError(conflict);
    expect(() => local.atomic(() => local.knowledge.addEvaluation(evaluation({ notes: "Changed review" })))).toThrowError(conflict);
    // An evaluation ID is unique per room, so another workflow cannot reuse it either.
    const other = library("other-procedure");
    local.atomic(() => local.knowledge.add(other.entry));
    expect(() => local.atomic(() => local.knowledge.addEvaluation(other.evaluation()))).toThrowError(conflict);
    expect(local.knowledge.get(room, "procedure")).toEqual(entry);
    expect(local.knowledge.evaluations(room, "procedure")).toEqual([passing]);
    expect(local.knowledge.evaluations(room, "other-procedure")).toEqual([]);
  });

  it("refuses a replay whose stored body no longer hashes to its body_hash", () => {
    const corrupt = expect.objectContaining({ code: "CONTENT_WORKFLOW_RECORD_CORRUPT", status: 500 });
    const workflowStore = store(), { entry } = library();
    workflowStore.atomic(() => workflowStore.knowledge.add(entry));
    workflowStore.db.exec("UPDATE content_workflow_records SET body='{}' WHERE kind='workflow'");
    expect(() => workflowStore.atomic(() => workflowStore.knowledge.add(structuredClone(entry)))).toThrowError(corrupt);

    const evaluationStore = store(), { entry: entry2, evaluation } = library(), passing = evaluation();
    evaluationStore.atomic(() => { evaluationStore.knowledge.add(entry2); evaluationStore.knowledge.addEvaluation(passing); });
    evaluationStore.db.exec("UPDATE content_workflow_records SET body='{}' WHERE kind='evaluation'");
    expect(() => evaluationStore.atomic(() => evaluationStore.knowledge.addEvaluation(structuredClone(passing)))).toThrowError(corrupt);
  });

  it("answers an identical replay even when the library is full", () => {
    const local = store(), { entry } = library();
    local.atomic(() => {
      local.knowledge.add(entry);
      for (let i = 1; i < CONTENT_WORKFLOW_LIMITS.workflowsPerRoom; i++)
        local.knowledge.add(library(`procedure-${i}`).entry);
    });
    expect(() => local.atomic(() => local.knowledge.add(library("one-more").entry))).toThrowError(
      expect.objectContaining({ code: "CONTENT_WORKFLOW_LIBRARY_FULL", status: 409 }));
    expect(() => local.atomic(() => local.knowledge.add(structuredClone(entry)))).not.toThrow();
    expect(() => local.atomic(() => local.knowledge.add({ ...entry, name: "Changed" }))).toThrowError(conflict);
  });
});
