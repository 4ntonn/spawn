import { afterEach, describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash, type SqlLike } from "../../src/common";
import { CreatorPipelineRecords } from "../../src/core/creator-pipeline-records";
import { creatorContinuations, creatorContinuationNextAt, recordCreatorContinuationFailure } from "../../src/core/creator-pipeline-continuation";
import { ContentWorkflowRecords } from "../../src/core/content-workflow-records";
import { creatorBytesDigest, boundedCreatorStream } from "../../src/core/creator-media-policy";
import { CentralLifecyclePublisher } from "../../src/social/lifecycle-publisher";
import { creatorDefinition } from "../../../src/api/creatorPipelineSchemas";
import { contentWorkflowEntry, contentWorkflowEvaluation, type ContentWorkflowEvaluation } from "../../../src/api/contentWorkflowSchemas";

const scope = { owner_id: "fixture-owner", project_id: "fixture-project" };
const room = "fixture-room", now = 1_800_000_000_000;
const session = { scope, session_ref: "fixture-session", session_epoch: 1, expires_at_ms: now + 3_600_000 };
const work: { directory: string; db?: DatabaseSync }[] = [];
function database() {
  const state: { directory: string; db?: DatabaseSync } = { directory: mkdtempSync(join(tmpdir(), "creator-records-")) };
  work.push(state);
  const reopen = () => {
    state.db?.close();
    const db = new DatabaseSync(join(state.directory, "local.sqlite"));
    db.exec("PRAGMA journal_mode=WAL");
    state.db = db;
    const sql: SqlLike = { exec<T>(query: string, ...args: unknown[]): T[] {
      const statement = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query)) return statement.all(...args as SQLInputValue[]) as T[];
      statement.run(...args as SQLInputValue[]);
      return [];
    } };
    const atomic = <T>(fn: () => T): T => {
      db.exec("BEGIN IMMEDIATE");
      try { const result = fn(); db.exec("COMMIT"); return result; }
      catch (error) { db.exec("ROLLBACK"); throw error; }
    };
    return { sql, atomic, records: new CreatorPipelineRecords(sql, scope), knowledge: new ContentWorkflowRecords(sql, scope) };
  };
  return { reopen };
}
afterEach(() => { for (const item of work.splice(0)) { item.db?.close(); rmSync(item.directory, { recursive: true, force: true }); } });
function stored(state = "running", nodeState = "running", next: number | null = now) {
  return { continuation_session: session, run: {
    run_id: "run", pipeline_id: "pipeline", room_id: room, revision: 1, state,
    progression: "automatic", cancellation_pending: false,
    nodes: [{ node_id: "node", state: nodeState }],
    automation: { state: "ready", next_attempt_at: next },
    updated_at: new Date(now).toISOString(),
  } };
}
// The smallest workflow and evaluation both schemas accept, built the way a host builds them.
function library() {
  const sourceBytes=new TextEncoder().encode("synthetic permitted source");
  const definition=creatorDefinition.parse({version:1,name:"Fixture crop",preset_id:null,
    sources:[{source_id:"source",name:"Synthetic source",fingerprint:creatorBytesDigest(sourceBytes),bytes:sourceBytes.length,duration_ms:1000,mime_type:"video/mp4"}],
    nodes:[{node_id:"node",kind:"render_clip",source:{kind:"local",source_id:"source"},in_ms:0,out_ms:1000,aspect:"9:16",crop:{x:0,y:0,width:1,height:1},captions:[],audio:"muted"}]});
  const source={run_id:"run",pipeline_id:"pipeline",run_revision:1,review_id:"review",review_hash:hash("fixture review"),
    run_updated_at:new Date(now).toISOString(),outputs:[{node_id:"node",kind:"browser_reported_local",sha256:hash("synthetic held output")}]};
  const entry=contentWorkflowEntry.parse({record_version:1,workflow_id:"procedure",room_id:room,name:"Fixture procedure",summary:"Synthetic local assessment",tags:[],definition,definition_hash:hash(definition),source,created_at:new Date(now).toISOString()});
  const evaluation=(overrides:Record<string,unknown>={})=>({evaluation_id:"evaluation",workflow_id:"procedure",room_id:room,
    run_id:"run",run_revision:1,definition_hash:entry.definition_hash,rubric_version:"content-quality-v1",
    scores:{brief_adherence:3,visual_quality:3,continuity:3,technical_delivery:3,reusability:3},notes:"Synthetic manual review",
    result:"manual_pass",reviewer:{kind:"owner",owner_id:scope.owner_id},evidence_class:"server_recorded_run_with_manual_review",source,created_at:entry.created_at,...overrides});
  return {entry,evaluation};
}
describe("local Creator record and held-effect boundaries", () => {
  it("retains a scheduled original across SQLite restart and holds unknown outcomes", () => {
    const f = database(); let local = f.reopen();
    local.atomic(() => local.records.put("run", room, "run", stored()));
    local = f.reopen();
    const original = creatorContinuations(local.sql, scope, now)[0];
    expect(original).toEqual({ run_id: "run", room_id: room, session, next_at: now, attempts: 0 });
    expect(creatorContinuationNextAt(local.sql, scope)).toBe(now);
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, original, {code:"TEMPORARY"}, now));
    expect(creatorContinuationNextAt(local.sql, scope)).toBe(now + 30000);
    expect(creatorContinuations(local.sql, scope, now)).toEqual([]);
    local.atomic(() => local.records.put("run", room, "run", stored("running","outcome_unknown",now+30000)));
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, original, {code:"LOST_REPLY"}, now+30000));
    local = f.reopen();
    expect(creatorContinuationNextAt(local.sql, scope)).toBeNull();
    expect(local.records.read("run", room, "run")).toMatchObject({run:{automation:{state:"outcome_unknown",next_attempt_at:null}}});
  });
  it("schedules a ready retry when the run was saved without a next attempt during the attempt", () => {
    const f = database(); const local = f.reopen();
    local.atomic(() => local.records.put("run", room, "run", stored()));
    const original = creatorContinuations(local.sql, scope, now)[0];
    // put() with no next attempt removes the continuation row.
    local.atomic(() => local.records.put("run", room, "run", stored("running", "running", null)));
    expect(creatorContinuationNextAt(local.sql, scope)).toBeNull();
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, original, {code:"TEMPORARY"}, now + 1));
    expect(local.records.read("run", room, "run")).toMatchObject({run:{automation:{state:"ready",next_attempt_at:now+30001}}});
    expect(creatorContinuationNextAt(local.sql, scope)).toBe(now + 30001);
    expect(creatorContinuations(local.sql, scope, now + 30001).map((c) => c.run_id)).toEqual(["run"]);
  });
  it("keeps the retry backoff when each attempt saves the run without a next attempt", () => {
    const f = database(); const local = f.reopen();
    local.atomic(() => local.records.put("run", room, "run", stored()));
    const first = creatorContinuations(local.sql, scope, now)[0];
    local.atomic(() => local.records.put("run", room, "run", stored("running", "running", null)));
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, first, {code:"TEMPORARY"}, now));
    expect(creatorContinuationNextAt(local.sql, scope)).toBe(now + 30000);
    const second = creatorContinuations(local.sql, scope, now + 30000)[0];
    local.atomic(() => local.records.put("run", room, "run", stored("running", "running", null)));
    expect(creatorContinuationNextAt(local.sql, scope)).toBeNull();
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, second, {code:"TEMPORARY"}, now + 30000));
    expect(creatorContinuationNextAt(local.sql, scope)).toBe(now + 90000);
  });
  it("does not reschedule a terminal cancellation or allow a foreign run ID to alter its schedule", () => {
    const f = database(); const local = f.reopen();
    local.atomic(() => local.records.put("run", room, "run", stored()));
    const original = creatorContinuations(local.sql, scope, now)[0];
    const foreign = new CreatorPipelineRecords(local.sql,{owner_id:"other-owner",project_id:"other-project"});
    expect(() => local.atomic(() => foreign.put("run",room,"run",stored("running","running",now+90000))))
      .toThrow("CREATOR_RECORD_SCOPE_CONFLICT");
    expect(creatorContinuationNextAt(local.sql,scope)).toBe(now);
    expect(creatorContinuationNextAt(local.sql,{owner_id:"other-owner",project_id:"other-project"})).toBeNull();
    const cancelled = stored("cancelled","cancelled",null);
    local.atomic(() => local.records.put("run",room,"run",cancelled));
    local.atomic(() => recordCreatorContinuationFailure(local.sql,scope,original,{code:"LATE_FAILURE"},now+1));
    expect(local.records.read("run",room,"run")).toEqual(cancelled);
    expect(creatorContinuationNextAt(local.sql,scope)).toBeNull();
  });
  it("does not reschedule a completed run that still has a created node", () => {
    const f = database(); const local = f.reopen();
    local.atomic(() => local.records.put("run", room, "run", stored()));
    const original = creatorContinuations(local.sql, scope, now)[0];
    const completed = stored("completed", "created", null);
    local.atomic(() => local.records.put("run", room, "run", completed));
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, original, { code: "LATE_FAILURE" }, now + 1));
    expect(local.records.read("run", room, "run")).toEqual(completed);
    expect(creatorContinuationNextAt(local.sql, scope)).toBeNull();
  });
  it("does not reschedule a failed run that still has a running node", () => {
    const f = database(); const local = f.reopen();
    local.atomic(() => local.records.put("run", room, "run", stored()));
    const original = creatorContinuations(local.sql, scope, now)[0];
    const failed = stored("failed", "running", null);
    local.atomic(() => local.records.put("run", room, "run", failed));
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, original, { code: "LATE_FAILURE" }, now + 1));
    expect(local.records.read("run", room, "run")).toEqual(failed);
    expect(creatorContinuationNextAt(local.sql, scope)).toBeNull();
  });
  // The handler before the terminal guard rescheduled such a run: body
  // "ready" at now + 30 s (revision 2) and a schedule row with attempts 1.
  it.each([["completed", "created"], ["failed", "running"]])(
    "stops delivering a %s run with a %s node that an older failure rescheduled", (state, nodeState) => {
    const f = database(); let local = f.reopen();
    local.atomic(() => local.records.put("run", room, "run", stored()));
    const original = creatorContinuations(local.sql, scope, now)[0];
    const legacy = stored(state, nodeState, now + 30000);
    legacy.run.revision = 2;
    local.atomic(() => local.records.put("run", room, "run", legacy));
    local.sql.exec("UPDATE creator_run_continuations SET attempts=1 WHERE run_id='run'");
    local = f.reopen();
    const [due] = creatorContinuations(local.sql, scope, now + 30000);
    expect(due).toEqual({ ...original, next_at: now + 30000, attempts: 1 });
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, due, { code: "TEMPORARY" }, now + 30000));
    expect(local.records.read("run", room, "run")).toEqual(legacy);
    expect(creatorContinuationNextAt(local.sql, scope)).toBeNull();
    expect(creatorContinuations(local.sql, scope, now + 30000)).toEqual([]);
  });
  it.each([null, now])("backs off pending cancellation after a transient failure (previous due %s)", (next) => {
    const local = database().reopen();
    const put = (record: ReturnType<typeof stored>) =>
      local.atomic(() => local.records.put("run", room, "run", record));
    put(stored());
    const [original] = creatorContinuations(local.sql, scope, now);
    const record = stored("cancelled", "running", next);
    record.run.cancellation_pending = true;
    put(record);
    local.atomic(() => recordCreatorContinuationFailure(local.sql, scope, original, { code: "TEMPORARY" }, now));
    expect(creatorContinuationNextAt(local.sql, scope)).toBe(now + 30000);
    expect(creatorContinuations(local.sql, scope, now)).toHaveLength(0);
    expect(creatorContinuations(local.sql, scope, now + 30000)).toHaveLength(1);
  });
  it("reopens immutable workflow and manual review history without scheduling or publishing", () => {
    const f=database(); let local=f.reopen();
    const {entry,evaluation}=library(), passing=contentWorkflowEvaluation.parse(evaluation());
    local.atomic(() => {local.knowledge.add(entry);local.knowledge.addEvaluation(passing);});
    local=f.reopen();
    expect(local.knowledge.get(room,"procedure")).toEqual(entry);
    expect(local.knowledge.evaluations(room,"procedure")).toEqual([passing]);
    expect(() => local.atomic(() => local.knowledge.add({...entry,name:"Changed"}))).toThrow();
    expect(local.knowledge.get(room,"procedure")).toEqual(entry);
    expect(creatorContinuationNextAt(local.sql,scope)).toBeNull();
  });
  it("reads back a needs_revision evaluation that passes the rubric, which the evaluation schema accepts", () => {
    const f=database(); let local=f.reopen();
    const {entry,evaluation}=library();
    const sendBack=contentWorkflowEvaluation.parse(evaluation({result:"needs_revision",scores:{brief_adherence:4,visual_quality:4,continuity:4,technical_delivery:4,reusability:4}}));
    local.atomic(() => {local.knowledge.add(entry);local.knowledge.addEvaluation(sendBack);});
    local=f.reopen();
    expect(local.knowledge.evaluations(room,"procedure")).toEqual([sendBack]);
  });
  it("refuses at write time an evaluation its reader would report as corrupt, and stores nothing", () => {
    const f=database(); const local=f.reopen();
    const {entry,evaluation}=library(), passing=contentWorkflowEvaluation.parse(evaluation());
    local.atomic(() => local.knowledge.add(entry));
    // The inferred type cannot express that manual_pass needs every score >= 3, so this input type-checks.
    const failing=evaluation({scores:{brief_adherence:2,visual_quality:3,continuity:3,technical_delivery:3,reusability:3}}) as ContentWorkflowEvaluation;
    expect(contentWorkflowEvaluation.safeParse(failing).success).toBe(false);
    expect(() => local.atomic(() => local.knowledge.addEvaluation(failing))).toThrowError(expect.objectContaining({code:"CONTENT_WORKFLOW_RECORD_INVALID",status:422}));
    expect(local.knowledge.evaluations(room,"procedure")).toEqual([]);
    local.atomic(() => local.knowledge.addEvaluation(passing));
    expect(local.knowledge.evaluations(room,"procedure")).toEqual([passing]);
  });
  it("refuses at write time a workflow whose definition_hash does not cover its definition", () => {
    const f=database(); const local=f.reopen();
    const {entry}=library(), stale={...entry,definition_hash:hash("another definition")};
    expect(contentWorkflowEntry.safeParse(stale).success).toBe(true);
    expect(() => local.atomic(() => local.knowledge.add(stale))).toThrowError(expect.objectContaining({code:"CONTENT_WORKFLOW_RECORD_INVALID",status:422}));
    expect(local.knowledge.list(room)).toEqual([]);
    expect(() => local.knowledge.get(room,"procedure")).toThrow("NOT_FOUND");
  });
  it("keeps a stored evaluation that fails the rubric readable but still reports one changed after the write as corrupt", () => {
    const f=database(); const local=f.reopen();
    const {entry,evaluation}=library(), passing=contentWorkflowEvaluation.parse(evaluation());
    local.atomic(() => {local.knowledge.add(entry);local.knowledge.addEvaluation(passing);});
    expect(local.knowledge.evaluations(room,"procedure")).toEqual([passing]);
    // A manual_pass stored before the rubric rule may carry a failing
    // dimension; like a stored entry with a repeated tag, it stays readable.
    const failing=evaluation({scores:{brief_adherence:2,visual_quality:3,continuity:3,technical_delivery:3,reusability:3}});
    const replace=(body:string,bodyHash:string)=>local.sql.exec("UPDATE content_workflow_records SET body=?,body_hash=? WHERE kind='evaluation'",body,bodyHash);
    replace(JSON.stringify(failing),hash(failing));
    expect(local.knowledge.evaluations(room,"procedure")).toEqual([failing]);
    // ... but a row whose bytes no longer match its stored hash is corrupt.
    replace(JSON.stringify(passing),hash("changed after the write"));
    expect(() => local.knowledge.evaluations(room,"procedure")).toThrowError(expect.objectContaining({code:"CONTENT_WORKFLOW_RECORD_CORRUPT",status:500}));
  });
  it("retains media bytes exactly and refuses mismatched content before a storage adapter may acknowledge completion",async()=>{
    const bytes=new TextEncoder().encode("synthetic media bytes"), expected={bytes:bytes.length,sha256:creatorBytesDigest(bytes)};
    const valid=boundedCreatorStream(new Blob([bytes]).stream(),expected);
    expect(new Uint8Array(await new Response(valid.stream).arrayBuffer())).toEqual(bytes);
    expect(valid.complete()).toBe(true);
    const invalid=boundedCreatorStream(new Blob([bytes]).stream(),{...expected,sha256:"0".repeat(64)});
    await expect(new Response(invalid.stream).arrayBuffer()).rejects.toThrow("CREATOR_UPLOAD_INTEGRITY_FAILED");
    expect(invalid.complete()).toBe(false);
  });
  it("does not retry uncertain Publisher submission or send without the exact guard",async()=>{
    let calls=0,allowed=false;
    const client=new CentralLifecyclePublisher({origin:"https://publisher.invalid",
      hmacKey:btoa("fixture-key-only".padEnd(32,"0")),now:()=>now,binding:{async fetch(req){
        calls++;expect(req.headers.get("idempotency-key")).toBe("original-draft");
        throw new Error("synthetic lost reply");
      }}});
    const submit=()=>client.request("/v1/lifecycle/engineering-drafts",{method:"POST",key:"original-draft",body:{kind:"fixture"},guard:async()=>{if(!allowed)throw Error("HELD");}});
    await expect(submit()).rejects.toThrow("HELD");expect(calls).toBe(0);
    allowed=true;await expect(submit()).rejects.toMatchObject({code:"PUBLISHER_SUBMISSION_UNCERTAIN"});expect(calls).toBe(1);
  });
});
