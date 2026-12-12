import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DomainError, hash, type SqlLike } from "../../src/common";
import { ContentWorkflowRecords } from "../../src/core/content-workflow-records";
import { creatorBytesDigest } from "../../src/core/creator-media-policy";
import { creatorDefinition } from "../../../src/api/creatorPipelineSchemas";
import {
  CONTENT_WORKFLOW_LIMITS,
  contentWorkflowEntry,
  contentWorkflowEvaluation,
  type ContentWorkflowEntry,
  type ContentWorkflowEvaluation,
} from "../../../src/api/contentWorkflowSchemas";

const scope = { owner_id: "fixture-owner", project_id: "fixture-project" };
const now = 1_800_000_000_000;
const work: { directory: string; db: DatabaseSync }[] = [];

afterEach(() => {
  for (const item of work.splice(0)) {
    item.db.close();
    rmSync(item.directory, { recursive: true, force: true });
  }
});

function createStore() {
  const directory = mkdtempSync(join(tmpdir(), "content-workflow-guards-"));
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

function makeFixture(workflowId = "wf-1", roomId = "room-1") {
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
        node_id: "node",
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
        node_id: "node",
        kind: "browser_reported_local",
        sha256: hash("synthetic held output"),
      },
    ],
  };
  const entry = contentWorkflowEntry.parse({
    record_version: 1,
    workflow_id: workflowId,
    room_id: roomId,
    name: "Fixture procedure",
    summary: "Synthetic local assessment",
    tags: [],
    definition,
    definition_hash: hash(definition),
    source,
    created_at: new Date(now).toISOString(),
  });
  const makeEvaluation = (
    evaluationId = "eval-1",
    overrides: Record<string, unknown> = {},
  ) =>
    contentWorkflowEvaluation.parse({
      evaluation_id: evaluationId,
      workflow_id: workflowId,
      room_id: roomId,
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
  return { entry, makeEvaluation };
}

const invalid = expect.objectContaining({
  code: "CONTENT_WORKFLOW_RECORD_INVALID",
  status: 422,
});

describe("ContentWorkflowRecords single-pass snapshot and input guards", () => {
  it("snapshots add() once so a mutating room_id getter cannot bypass CONTENT_WORKFLOW_LIBRARY_FULL", () => {
    const { db, records } = createStore();
    for (let i = 0; i < CONTENT_WORKFLOW_LIMITS.workflowsPerRoom; i++) {
      records.add(makeFixture(`wf-${i}`, "full-room").entry);
    }

    const base = makeFixture("wf-overflow", "empty-room").entry;
    let roomReads = 0;
    const hostile: ContentWorkflowEntry = {
      ...base,
      get room_id() {
        roomReads++;
        // On multi-read code, reads 1-2 (replayed + count) see empty-room while
        // reads 3+ (insert + JSON.stringify + hash) switch to full-room.
        return roomReads <= 2 ? "empty-room" : "full-room";
      },
    };

    records.add(hostile);

    expect(roomReads).toBe(1);
    const fullCount = (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM content_workflow_records WHERE room='full-room' AND kind='workflow'",
        )
        .get() as { n: number }
    ).n;
    expect(fullCount).toBe(CONTENT_WORKFLOW_LIMITS.workflowsPerRoom);
    expect(records.get("empty-room", "wf-overflow").room_id).toBe("empty-room");
  });

  it("snapshots addEvaluation() once so a mutating workflow_id getter cannot bypass per-workflow limits", () => {
    const { db, records } = createStore();
    const wfA = makeFixture("wf-a", "room-1");
    const wfB = makeFixture("wf-b", "room-1");
    records.add(wfA.entry);
    records.add(wfB.entry);

    for (let i = 0; i < CONTENT_WORKFLOW_LIMITS.evaluationsPerWorkflow; i++) {
      records.addEvaluation(wfB.makeEvaluation(`eval-b-${i}`));
    }

    const baseEval = wfA.makeEvaluation("eval-sneak");
    let wfReads = 0;
    const hostileEval: ContentWorkflowEvaluation = {
      ...baseEval,
      get workflow_id() {
        wfReads++;
        // On multi-read code, reads 1-3 (get + replayed + count) see wf-a while
        // reads 4+ (insert + JSON.stringify + hash) switch to the full wf-b.
        return wfReads <= 3 ? "wf-a" : "wf-b";
      },
    };

    records.addEvaluation(hostileEval);

    expect(wfReads).toBe(1);
    const wfBCount = (
      db
        .prepare(
          "SELECT COUNT(*) AS n FROM content_workflow_records WHERE room='room-1' AND kind='evaluation' AND workflow='wf-b'",
        )
        .get() as { n: number }
    ).n;
    expect(wfBCount).toBe(CONTENT_WORKFLOW_LIMITS.evaluationsPerWorkflow);
    expect(records.evaluations("room-1", "wf-a")).toHaveLength(1);
  });

  it("reads entry and evaluation payloads once during replay and insert", () => {
    const { records } = createStore();
    const { entry, makeEvaluation } = makeFixture("wf-once", "room-1");

    let entryNameReads = 0;
    const trackedEntry: ContentWorkflowEntry = {
      ...entry,
      get name() {
        entryNameReads++;
        return entry.name;
      },
    };
    records.add(trackedEntry);
    expect(entryNameReads).toBe(1);

    let evalNotesReads = 0;
    const evalBase = makeEvaluation("eval-once");
    const trackedEval: ContentWorkflowEvaluation = {
      ...evalBase,
      get notes() {
        evalNotesReads++;
        return evalBase.notes;
      },
    };
    records.addEvaluation(trackedEval);
    expect(evalNotesReads).toBe(1);
  });

  it("rejects non-object, unserializable, throwing-getter, revoked-Proxy, and non-string-id inputs with 422 DomainError", () => {
    const { records } = createStore();
    const { entry, makeEvaluation } = makeFixture("wf-1", "room-1");
    records.add(entry);

    const circular: Record<string, unknown> = {
      ...entry,
      workflow_id: "wf-circ",
    };
    circular.self = circular;

    const withBigInt = { ...entry, workflow_id: "wf-big", extra: 1n };
    const throwingGetter = {
      ...entry,
      get workflow_id(): string {
        throw new Error("getter exploded");
      },
    };
    const revoked = Proxy.revocable(entry, {});
    revoked.revoke();

    const toJsonUndefined = { ...entry, toJSON: () => undefined };
    const toJsonPrimitive = { ...entry, toJSON: () => "not-an-object" };
    const toJsonArray = { ...entry, toJSON: () => [] };
    const nonStringIds = { ...entry, workflow_id: 123, room_id: null };

    const badInputs: unknown[] = [
      null,
      undefined,
      "string",
      42,
      [],
      circular,
      withBigInt,
      throwingGetter,
      revoked.proxy,
      toJsonUndefined,
      toJsonPrimitive,
      toJsonArray,
      nonStringIds,
    ];

    for (const bad of badInputs) {
      let addError: unknown;
      try {
        records.add(bad as ContentWorkflowEntry);
      } catch (error) {
        addError = error;
      }
      expect(addError).toBeInstanceOf(DomainError);
      expect(addError).toMatchObject(invalid);

      let evalError: unknown;
      try {
        records.addEvaluation(bad as ContentWorkflowEvaluation);
      } catch (error) {
        evalError = error;
      }
      expect(evalError).toBeInstanceOf(DomainError);
      expect(evalError).toMatchObject(invalid);
    }

    // Valid evaluation still succeeds after malformed attempts.
    records.addEvaluation(makeEvaluation("eval-ok"));
    expect(records.evaluations("room-1", "wf-1")).toHaveLength(1);
  });

  it("snapshots workflow_id once so a mutating getter cannot bypass replayed() into a raw SQLite unique error", () => {
    const { records } = createStore();
    const existing = makeFixture("wf-existing", "room-1").entry;
    records.add(existing);

    const base = makeFixture("wf-fresh", "room-1").entry;
    let idReads = 0;
    const hostile: ContentWorkflowEntry = {
      ...base,
      get workflow_id() {
        idReads++;
        // On multi-read code, replayed() reads wf-fresh (miss), then insert()
        // reads wf-existing and crashes SQLite with UNIQUE constraint failed.
        return idReads <= 2 ? "wf-fresh" : "wf-existing";
      },
    };

    records.add(hostile);

    expect(idReads).toBe(1);
    expect(records.get("room-1", "wf-fresh").workflow_id).toBe("wf-fresh");
    expect(records.get("room-1", "wf-existing")).toEqual(existing);
  });

  it("freezes the constructor scope so later caller mutation cannot cross tenant boundaries", () => {
    const { sql } = createStore();
    const mutableScope = { owner_id: "owner-a", project_id: "proj-a" };
    const records = new ContentWorkflowRecords(sql, mutableScope);
    const { entry } = makeFixture("wf-tenant", "room-1");
    records.add(entry);

    mutableScope.owner_id = "owner-b";
    mutableScope.project_id = "proj-b";

    expect(records.get("room-1", "wf-tenant")).toEqual(entry);
    expect(records.list("room-1")).toHaveLength(1);
  });
});
