import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchFileHandoff } from "../src/core/research-file-handoff.mjs";

const sha256 = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
const canonicalJson = (v: unknown): string =>
  v === null || typeof v !== "object"
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? "[" + v.map(canonicalJson).join(",") + "]"
      : "{" +
        Object.keys(v)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + canonicalJson((v as Record<string, unknown>)[k]))
          .join(",") +
        "}";
const wire = { canonicalJson, parseEnvelope: (v: unknown) => structuredClone(v) };

const assignment = { agenda_id: "agenda", question_id: "question", assignment_id: "research" };
const endpoint = { room_ref: "ref-a", project_ref: "ref-project-a" };
const actor = { principal_ref: "ref-owner-a", installation_ref: "ref-install-a", agent_ref: "ref-agent-a" };
const author = {
  owner_id: "owner-a",
  project_id: "project-a",
  room_id: "a",
  agent_id: "agent-a",
  installation_id: "install-a",
  installation_epoch: 1,
  endpoint,
  actor,
};
const source = {
  kind: "file",
  manifest_ref: "manifest-one",
  manifest_sha256: sha256("manifest"),
  artifact_ref: "artifact-one",
  sha256: sha256("bytes"),
  size_bytes: 12,
};
const selection = { job_id: "job-one", upload_id: "upload-one" };
const descriptor = { name: "proof.lean", media_type: "text/plain", size_bytes: 12, sha256: "0".repeat(64) };

function packet(revision = 1, parent: string | null = null) {
  const candidate = {
    candidate_id: "proof",
    revision,
    parent_sha256: parent,
    statement_sha256: sha256("statement"),
    producer_ref: actor.agent_ref,
    source,
    checker_policy_sha256: sha256("policy"),
    supporting_evidence: [],
  };
  const payload = { kind: revision === 1 ? "candidate" : "correction", candidate };
  const envelope = {
    version: "spawn.research.exchange.v1",
    assignment,
    source: endpoint,
    target: { room_ref: "ref-m", project_ref: "ref-project-m" },
    actor,
    payload,
    payload_sha256: sha256(canonicalJson(payload)),
    expires_at_ms: 10_000,
  };
  return { envelope, envelope_sha256: sha256(canonicalJson(envelope)), candidate_sha256: sha256(canonicalJson(candidate)) };
}

function makeHandoff() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  const handoff = new ResearchFileHandoff(
    sql,
    <T>(fn: () => T) => fn(),
    "main-research",
    wire,
    sha256,
    { inspect: () => ({ job_id: selection.job_id, upload_id: selection.upload_id, descriptor }) },
    {
      authorizeRecord: () => ({ author, selection, source }),
      authorizeSupport: () => true,
    },
    () => 1000,
  );
  return { db, handoff };
}

describe("research-file-handoff stored candidate rows", () => {
  it("refuses a damaged stored candidate on replay with RESEARCH_FILE_DENIED", () => {
    for (const body of ["{not valid json", "null", "[]", "{}", JSON.stringify({ author, candidate: null })]) {
      const { db, handoff } = makeHandoff();
      try {
        const p = packet();
        expect(handoff.register(p, "a")).toEqual({ candidate_sha256: p.candidate_sha256, revision: 1 });
        db.prepare("UPDATE research_file_candidates_v1 SET body=?").run(body);
        expect(() => handoff.register(p, "a")).toThrow("RESEARCH_FILE_DENIED");
      } finally {
        db.close();
      }
    }
  });

  it("refuses a correction whose stored previous revision is damaged with RESEARCH_FILE_DENIED", () => {
    for (const body of ["{not valid json", "null", "[]", JSON.stringify({ author, candidate: null }), "{}"]) {
      const { db, handoff } = makeHandoff();
      try {
        const first = packet();
        handoff.register(first, "a");
        db.prepare("UPDATE research_file_candidates_v1 SET body=?").run(body);
        expect(() => handoff.register(packet(2, first.candidate_sha256), "a")).toThrow("RESEARCH_FILE_DENIED");
        expect(db.prepare("SELECT COUNT(*) AS n FROM research_file_candidates_v1").get()).toEqual({ n: 1 });
      } finally {
        db.close();
      }
    }
  });

  it("still replays a sound candidate and records its correction", () => {
    const { db, handoff } = makeHandoff();
    try {
      const first = packet();
      const r = handoff.register(first, "a");
      expect(handoff.register(first, "a")).toEqual(r);
      const second = packet(2, first.candidate_sha256);
      expect(handoff.register(second, "a")).toEqual({ candidate_sha256: second.candidate_sha256, revision: 2 });
    } finally {
      db.close();
    }
  });
});
