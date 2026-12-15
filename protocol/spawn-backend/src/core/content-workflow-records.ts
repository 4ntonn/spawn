import { z } from "zod";
import {
  CONTENT_WORKFLOW_LIMITS,
  contentWorkflowEntry,
  contentWorkflowEvaluation,
  storedContentWorkflowEntry,
  storedContentWorkflowEvaluation,
  type ContentWorkflowEntry,
  type ContentWorkflowEvaluation,
} from "../../../src/api/contentWorkflowSchemas";
import type { CreatorDefinition } from "../../../src/api/creatorPipelineSchemas";
import { assert, bytes, hash, rows, type SqlLike } from "../common";

type Scope = { owner_id: string; project_id: string };
type RecordRow = {
  id: string;
  room: string;
  workflow: string;
  body: string;
  body_hash: string;
};
type RecordSnapshot = {
  body: string;
  bodyHash: string;
  parsed: Record<string, unknown>;
};
/** One set of checks serves both paths: a stored row that fails is corrupt
 * (500), a caller's record that fails is invalid (422) and is never stored. */
type Refusal = readonly [code: string, status: number];
const CORRUPT: Refusal = ["CONTENT_WORKFLOW_RECORD_CORRUPT", 500];
const INVALID: Refusal = ["CONTENT_WORKFLOW_RECORD_INVALID", 422];

/** Immutable, bounded procedural knowledge. The caller owns the same-SQL
 * session transaction; this store never schedules work or admits inference. */
export class ContentWorkflowRecords {
  private readonly scope: Scope;

  constructor(
    private readonly sql: SqlLike,
    scope: Scope,
  ) {
    this.scope = {
      owner_id: scope.owner_id,
      project_id: scope.project_id,
    };
    sql.exec(
      "CREATE TABLE IF NOT EXISTS content_workflow_records(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,workflow TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,PRIMARY KEY(owner,project,room,kind,id))",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS content_workflow_scope ON content_workflow_records(owner,project,room,kind,workflow)",
    );
  }

  private decode<T>(schema: z.ZodType<T>, row: RecordRow, [code, status]: Refusal): T {
    assert(
      typeof row.body === "string" && typeof row.body_hash === "string",
      code,
      status,
    );
    assert(
      bytes(row.body) <= CONTENT_WORKFLOW_LIMITS.recordBytes,
      code,
      status,
    );
    let value: unknown;
    try {
      value = JSON.parse(row.body);
    } catch {
      assert(false, code, status);
    }
    assert(
      hash(value) === row.body_hash,
      code,
      status,
    );
    const parsed = schema.safeParse(value);
    assert(parsed.success, code, status);
    return parsed.data;
  }

  private entry(row: RecordRow, refusal: Refusal = CORRUPT): ContentWorkflowEntry {
    // A new entry meets the current rules. A stored entry may predate the
    // repeated-tag rule; it stays readable so it cannot block its room.
    const schema = refusal === INVALID ? contentWorkflowEntry : storedContentWorkflowEntry;
    const value = this.decode(schema, row, refusal);
    assert(
      value.workflow_id === row.id &&
        value.workflow_id === row.workflow &&
        value.room_id === row.room &&
        hash(value.definition) === value.definition_hash,
      ...refusal,
    );
    return value;
  }

  private evaluation(
    row: RecordRow,
    definition: CreatorDefinition,
    refusal: Refusal = CORRUPT,
  ): ContentWorkflowEvaluation {
    // A new evaluation meets the current rubric rule. A stored evaluation
    // may predate the manual_pass rule; it stays readable so it cannot
    // block its workflow's evaluations.
    const schema = refusal === INVALID ? contentWorkflowEvaluation : storedContentWorkflowEvaluation;
    const value = this.decode(schema, row, refusal);
    // The schema alone decides result against scores: manual_pass needs every
    // dimension at 3 or more, while needs_revision is valid at any score.
    // The schema cannot see the workflow definition, so the store also checks
    // the source outputs against it here, mirroring the entry's own guard:
    // every output must reference a definition node of the matching kind
    // (generated_artifacts from a generate_video node, browser_reported_local
    // from a render_clip node). An evaluation that vouches for outputs the
    // workflow never defined would otherwise be stored as reviewed evidence.
    const nodeKinds = new Map(
      definition.nodes.map((node) => [node.node_id, node.kind] as const),
    );
    const outputsMatchDefinition = value.source.outputs.every((output) => {
      const nodeKind = nodeKinds.get(output.node_id);
      if (!nodeKind) return false;
      const expectedKind =
        output.kind === "generated_artifacts" ? "generate_video" : "render_clip";
      return nodeKind === expectedKind;
    });
    assert(
      value.evaluation_id === row.id &&
        value.workflow_id === row.workflow &&
        value.room_id === row.room &&
        value.definition_hash === hash(definition) &&
        value.run_id === value.source.run_id &&
        value.run_revision === value.source.run_revision &&
        value.reviewer.owner_id === this.scope.owner_id &&
        outputsMatchDefinition,
      ...refusal,
    );
    return value;
  }

  get(room: string, workflow: string): ContentWorkflowEntry {
    const row = rows<RecordRow>(
      this.sql,
      "SELECT id,room,workflow,body,body_hash FROM content_workflow_records WHERE owner=? AND project=? AND room=? AND kind='workflow' AND id=?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      workflow,
    )[0];
    assert(row, "NOT_FOUND", 404);
    return this.entry(row);
  }

  list(room: string): ContentWorkflowEntry[] {
    return rows<RecordRow>(
      this.sql,
      "SELECT id,room,workflow,body,body_hash FROM content_workflow_records WHERE owner=? AND project=? AND room=? AND kind='workflow' ORDER BY rowid DESC LIMIT ?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      CONTENT_WORKFLOW_LIMITS.workflowsPerRoom,
    ).map((row) => this.entry(row));
  }

  evaluations(room: string, workflow: string): ContentWorkflowEvaluation[] {
    const entry = this.get(room, workflow);
    return rows<RecordRow>(
      this.sql,
      "SELECT id,room,workflow,body,body_hash FROM content_workflow_records WHERE owner=? AND project=? AND room=? AND kind='evaluation' AND workflow=? ORDER BY rowid DESC LIMIT ?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      workflow,
      CONTENT_WORKFLOW_LIMITS.evaluationsPerWorkflow,
    ).map((row) => this.evaluation(row, entry.definition));
  }

  private count(room: string, kind: string, workflow?: string): number {
    return rows<{ n: number }>(
      this.sql,
      "SELECT COUNT(*) AS n FROM content_workflow_records WHERE owner=? AND project=? AND room=? AND kind=?" +
        (workflow ? " AND workflow=?" : ""),
      this.scope.owner_id,
      this.scope.project_id,
      room,
      kind,
      ...(workflow ? [workflow] : []),
    )[0].n;
  }

  /** Snapshot caller input in a single JSON pass so mutating getters cannot
   * diverge across replay, limit, validation, and insert steps, and malformed
   * or unserializable inputs fail closed with typed 422 errors. */
  private snapshot(value: unknown): RecordSnapshot {
    assert(value !== null && typeof value === "object", ...INVALID);
    let isArray = false;
    let body: string | undefined;
    try {
      isArray = Array.isArray(value);
      if (!isArray) body = JSON.stringify(value);
    } catch {
      assert(false, ...INVALID);
    }
    assert(!isArray && typeof body === "string", ...INVALID);
    assert(
      bytes(body) <= CONTENT_WORKFLOW_LIMITS.recordBytes,
      "CONTENT_WORKFLOW_RECORD_TOO_LARGE",
      422,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      assert(false, ...INVALID);
    }
    assert(
      parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
      ...INVALID,
    );
    return {
      body,
      bodyHash: hash(parsed),
      parsed: parsed as Record<string, unknown>,
    };
  }

  private requireId(value: unknown): string {
    assert(typeof value === "string" && value.length > 0, ...INVALID);
    return value;
  }

  /** A record ID is written once. Re-sending the stored record (same canonical
   * hash) is an idempotent replay; other content under that ID is a conflict. */
  private replayed(
    kind: "workflow" | "evaluation",
    id: string,
    room: string,
    workflow: string,
    bodyHash: string,
  ): boolean {
    const stored = rows<RecordRow>(
      this.sql,
      "SELECT id,room,workflow,body,body_hash FROM content_workflow_records WHERE owner=? AND project=? AND room=? AND kind=? AND id=?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      kind,
      id,
    )[0];
    if (!stored) return false;
    assert(
      stored.workflow === workflow && stored.body_hash === bodyHash,
      "CONTENT_WORKFLOW_RECORD_CONFLICT",
      409,
    );
    // A replay is only the stored record if its body still hashes to the
    // claimed body_hash, the same integrity decode() enforces on reads.
    // Trusting the column alone would answer success for a corrupted row
    // that get/list then refuse as corrupt.
    assert(
      typeof stored.body === "string" &&
        bytes(stored.body) <= CONTENT_WORKFLOW_LIMITS.recordBytes,
      ...CORRUPT,
    );
    let storedValue: unknown;
    try {
      storedValue = JSON.parse(stored.body);
    } catch {
      assert(false, ...CORRUPT);
    }
    assert(hash(storedValue) === bodyHash, ...CORRUPT);
    return true;
  }

  private insert(
    kind: "workflow" | "evaluation",
    id: string,
    room: string,
    workflow: string,
    snap: RecordSnapshot,
    definition?: CreatorDefinition,
  ) {
    // The reader's checks run on the row before it is stored, so nothing the
    // store would later report as corrupt is ever written.
    const record: RecordRow = {
      id,
      room,
      workflow,
      body: snap.body,
      body_hash: snap.bodyHash,
    };
    if (kind === "workflow") this.entry(record, INVALID);
    else this.evaluation(record, definition!, INVALID);
    // No UPDATE or replacement path: source evidence and reviews remain exact.
    this.sql.exec(
      "INSERT INTO content_workflow_records(kind,id,owner,project,room,workflow,body,body_hash) VALUES(?,?,?,?,?,?,?,?)",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      workflow,
      snap.body,
      snap.bodyHash,
    );
  }

  add(entry: ContentWorkflowEntry): void {
    const snap = this.snapshot(entry);
    const workflowId = this.requireId(snap.parsed.workflow_id);
    const roomId = this.requireId(snap.parsed.room_id);
    if (
      this.replayed(
        "workflow",
        workflowId,
        roomId,
        workflowId,
        snap.bodyHash,
      )
    )
      return;
    assert(
      this.count(roomId, "workflow") <
        CONTENT_WORKFLOW_LIMITS.workflowsPerRoom,
      "CONTENT_WORKFLOW_LIBRARY_FULL",
      409,
    );
    this.insert("workflow", workflowId, roomId, workflowId, snap);
  }

  addEvaluation(evaluation: ContentWorkflowEvaluation): void {
    const snap = this.snapshot(evaluation);
    const room = this.requireId(snap.parsed.room_id);
    const workflowId = this.requireId(snap.parsed.workflow_id);
    const evaluationId = this.requireId(snap.parsed.evaluation_id);
    const workflow = this.get(room, workflowId);
    if (
      this.replayed(
        "evaluation",
        evaluationId,
        room,
        workflowId,
        snap.bodyHash,
      )
    )
      return;
    assert(
      this.count(room, "evaluation") <
        CONTENT_WORKFLOW_LIMITS.evaluationsPerRoom &&
        this.count(room, "evaluation", workflowId) <
          CONTENT_WORKFLOW_LIMITS.evaluationsPerWorkflow,
      "CONTENT_WORKFLOW_EVALUATION_LIMIT",
      409,
    );
    this.insert(
      "evaluation",
      evaluationId,
      room,
      workflowId,
      snap,
      workflow.definition,
    );
  }
}
