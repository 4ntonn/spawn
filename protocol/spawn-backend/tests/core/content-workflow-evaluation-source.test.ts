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
  contentWorkflowEntry,
  contentWorkflowEvaluation,
} from "../../../src/api/contentWorkflowSchemas";

const scope = { owner_id: "fixture-owner", project_id: "fixture-project" };
const room = "fixture-room";
const now = 1_800_000_000_000;
const work: { directory: string; db: DatabaseSync }[] = [];

afterEach(() => {
  for (const item of work.splice(0)) {
    item.db.close();
    rmSync(item.directory, { recursive: true, force: true });
  }
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), "content-workflow-evsource-"));
  const db = new DatabaseSync(join(directory, "local.sqlite"));
  work.push({ directory, db });
  const sql: SqlLike = {
    exec<T>(query: string, ...args: unknown[]): T[] {
      const statement = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query))
        return statement.all(...(args as SQLInputValue[])) as T[];
      statement.run(...(args as SQLInputValue[]));
      return [];
    },
  };
  return { db, sql, records: new ContentWorkflowRecords(sql, scope) };
}

function makeFixtures() {
  const sourceBytes = new TextEncoder().encode("synthetic permitted source");
  const definition = creatorDefinition.parse({
    version: 1,
    name: "Fixture crop",
    preset_id: null,
    sources: [
      {
        source_id: "source",
        name: "Synthetic source",
        fingerprint: creatorBytesDigest(sourceBytes),
        bytes: sourceBytes.length,
        duration_ms: 1000,
        mime_type: "video/mp4",
      },
    ],
    nodes: [
      {
        node_id: "video",
        kind: "generate_video",
        prompt: "A test clip",
        recipe_id: null,
        role_id: null,
        reference_artifact_id: null,
      },
      {
        node_id: "clip",
        kind: "render_clip",
        source: { kind: "local", source_id: "source" },
        in_ms: 0,
        out_ms: 1000,
        aspect: "9:16",
        crop: { x: 0, y: 0, width: 1, height: 1 },
        captions: [],
        audio: "muted",
      },
    ],
  });
  const source = {
    run_id: "run-1",
    pipeline_id: "pipeline-1",
    run_revision: 1,
    review_id: "review-1",
    review_hash: hash("fixture review"),
    run_updated_at: new Date(now).toISOString(),
    outputs: [
      {
        node_id: "video",
        kind: "generated_artifacts",
        artifact_ids: ["artifact-1"],
      },
      {
        node_id: "clip",
        kind: "browser_reported_local",
        sha256: hash("synthetic held output"),
      },
    ],
  };
  const entry = contentWorkflowEntry.parse({
    record_version: 1,
    workflow_id: "workflow-1",
    room_id: room,
    name: "Fixture procedure",
    summary: "Synthetic local assessment",
    tags: [],
    definition,
    definition_hash: hash(definition),
    source,
    created_at: new Date(now).toISOString(),
  });
  const makeEvaluation = (overrides: Record<string, unknown> = {}) =>
    contentWorkflowEvaluation.parse({
      evaluation_id: "eval-1",
      workflow_id: entry.workflow_id,
      room_id: room,
      run_id: "run-1",
      run_revision: 1,
      definition_hash: entry.definition_hash,
      rubric_version: "content-quality-v1",
      scores: {
        brief_adherence: 4,
        visual_quality: 4,
        continuity: 4,
        technical_delivery: 4,
        reusability: 4,
      },
      notes: "Meets the brief.",
      result: "manual_pass",
      reviewer: { kind: "owner", owner_id: scope.owner_id },
      evidence_class: "server_recorded_run_with_manual_review",
      source,
      created_at: entry.created_at,
      ...overrides,
    });
  return { entry, makeEvaluation, source };
}

describe("ContentWorkflowRecords evaluation source outputs vs definition", () => {
  it("refuses addEvaluation when a source output references an unknown definition node", () => {
    const { records } = createStore();
    const { entry, makeEvaluation, source } = makeFixtures();
    records.add(entry);

    const ghost = makeEvaluation({
      evaluation_id: "eval-ghost",
      source: {
        ...source,
        outputs: [
          ...source.outputs,
          {
            node_id: "ghost-node",
            kind: "generated_artifacts",
            // Distinct from the video node's artifact: reusing it would
            // trip the one-producer rule before the unknown-node check.
            artifact_ids: ["artifact-ghost"],
          },
        ],
      },
    });

    expect(() => records.addEvaluation(ghost)).toThrowError(
      expect.objectContaining({
        code: "CONTENT_WORKFLOW_RECORD_INVALID",
        status: 422,
      }),
    );
    expect(records.evaluations(room, entry.workflow_id)).toEqual([]);
  });

  it("refuses addEvaluation when a source output kind does not match its definition node", () => {
    const { records } = createStore();
    const { entry, makeEvaluation, source } = makeFixtures();
    records.add(entry);

    // render_clip node claimed as generated_artifacts.
    const clipAsArtifacts = makeEvaluation({
      evaluation_id: "eval-mismatch-clip",
      source: {
        ...source,
        outputs: [
          {
            node_id: "clip",
            kind: "generated_artifacts",
            artifact_ids: ["artifact-1"],
          },
        ],
      },
    });
    expect(() => records.addEvaluation(clipAsArtifacts)).toThrowError(
      expect.objectContaining({
        code: "CONTENT_WORKFLOW_RECORD_INVALID",
        status: 422,
      }),
    );

    // generate_video node claimed as browser_reported_local.
    const videoAsLocal = makeEvaluation({
      evaluation_id: "eval-mismatch-video",
      source: {
        ...source,
        outputs: [
          {
            node_id: "video",
            kind: "browser_reported_local",
            sha256: hash("synthetic held output"),
          },
        ],
      },
    });
    expect(() => records.addEvaluation(videoAsLocal)).toThrowError(
      expect.objectContaining({
        code: "CONTENT_WORKFLOW_RECORD_INVALID",
        status: 422,
      }),
    );
    expect(records.evaluations(room, entry.workflow_id)).toEqual([]);
  });

  it("still stores and reads an evaluation whose source outputs match the definition", () => {
    const { records } = createStore();
    const { entry, makeEvaluation } = makeFixtures();
    records.add(entry);

    const valid = makeEvaluation({ evaluation_id: "eval-valid" });
    records.addEvaluation(valid);
    expect(records.evaluations(room, entry.workflow_id)).toEqual([valid]);
  });

  it("reports a stored evaluation row with an unknown source node as CONTENT_WORKFLOW_RECORD_CORRUPT", () => {
    const { db, records } = createStore();
    const { entry, makeEvaluation, source } = makeFixtures();
    records.add(entry);

    const tampered = makeEvaluation({
      evaluation_id: "eval-tampered",
      source: {
        ...source,
        outputs: [
          {
            node_id: "ghost-node",
            kind: "generated_artifacts",
            artifact_ids: ["artifact-1"],
          },
        ],
      },
    });
    const body = JSON.stringify(tampered);
    db.prepare(
      "INSERT INTO content_workflow_records(kind,id,owner,project,room,workflow,body,body_hash) VALUES(?,?,?,?,?,?,?,?)",
    ).run(
      "evaluation",
      tampered.evaluation_id,
      scope.owner_id,
      scope.project_id,
      room,
      entry.workflow_id,
      body,
      hash(tampered),
    );

    expect(() => records.evaluations(room, entry.workflow_id)).toThrowError(
      expect.objectContaining({
        code: "CONTENT_WORKFLOW_RECORD_CORRUPT",
        status: 500,
      }),
    );
  });
});
