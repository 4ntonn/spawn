import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchFileHandoff, existingResearchFiles } from "../src/core/research-file-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256 = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
const rawSha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function makeDb() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  return { db, sql };
}

describe("research-file-handoff manifest, clock, and null-input guards", () => {
  it("rejects null author and null/sparse manifest artifacts in existingResearchFiles.inspect with RESEARCH_FILE_SOURCE", () => {
    const { db, sql } = makeDb();
    try {
      const mHash = rawSha256("manifest");
      const filesWithNullArtifact = existingResearchFiles(
        sql,
        {
          read: () => ({
            kind: "owner_assignment",
            assignment_id: "job-1",
            state: "submitted",
            owner_id: "owner-a",
            project_id: "proj-a",
            room_id: "room-a",
            installation_id: "inst-1",
            bot_id: "agent-1",
            grant_epoch: 1,
            lease_generation: 1,
            submission: {
              manifest_hash: mHash,
              manifest: {
                version: 1,
                provenance_kind: "external_executor",
                job_id: "job-1",
                installation_id: "inst-1",
                grant_epoch: 1,
                lease_generation: 1,
                artifacts: [null],
              },
            },
          }),
        },
        { read: () => null },
        {},
        wire,
        sha256,
      );

      const source = {
        kind: "file",
        manifest_ref: "m-1",
        manifest_sha256: "sha256:" + mHash,
        artifact_ref: "u-1",
        sha256: sha256("payload"),
        size_bytes: 12,
      };
      const selection = { job_id: "job-1", upload_id: "u-1" };
      const author = {
        owner_id: "owner-a",
        project_id: "proj-a",
        room_id: "room-a",
        installation_id: "inst-1",
        agent_id: "agent-1",
        installation_epoch: 1,
      };

      expect(() => filesWithNullArtifact.inspect(selection, source, null as never)).toThrow("RESEARCH_FILE_SOURCE");
      expect(() => filesWithNullArtifact.inspect(selection, source, author)).toThrow("RESEARCH_FILE_SOURCE");
    } finally {
      db.close();
    }
  });

  it("rejects null packets in register and missing author.actor in registerRetained with typed errors", () => {
    const { db, sql } = makeDb();
    try {
      const handoff = new ResearchFileHandoff(
        sql,
        (fn: () => unknown) => fn(),
        "ns-1",
        wire,
        sha256,
        { inspect: () => ({ descriptor: {} }) },
        {
          authorizeRetainedRecord: () => ({
            assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
            candidate: {
              candidate_id: "cand-1",
              revision: 1,
              parent_sha256: null,
              statement_sha256: sha256("stmt"),
              checker_policy_sha256: sha256("pol"),
              producer_ref: "agent-1",
              source: {
                kind: "file",
                manifest_ref: "m-1",
                artifact_ref: "a-1",
                manifest_sha256: sha256("m"),
                sha256: sha256("b"),
                size_bytes: 10,
              },
              supporting_evidence: [],
            },
            author: { owner_id: "o-1", actor: null },
            selection: { kind: "private_received", offer_sha256: sha256("offer") },
          }),
        },
        () => 1000,
      );

      expect(() => handoff.register(null as never, {})).toThrow("RESEARCH_FILE_SOURCE");
      expect(() => handoff.registerRetained({}, {})).toThrow("RESEARCH_FILE_SOURCE");
    } finally {
      db.close();
    }
  });

  it("refuses negative clocks in read() instead of accepting expired grants", async () => {
    const { db, sql } = makeDb();
    try {
      let authorizeReadCalled = false;
      const handoff = new ResearchFileHandoff(
        sql,
        (fn: () => unknown) => fn(),
        "ns-1",
        wire,
        sha256,
        { inspect: () => ({ descriptor: {} }) },
        {
          readGrant: () => ({
            ref: "grant-1",
            epoch: 1,
            state: "active",
            expires_at_ms: 0,
            candidate_sha256: sha256("cand-1"),
            purpose: "research",
            assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
          }),
          authorizeRead: () => {
            authorizeReadCalled = true;
            return true;
          },
        },
        () => -1,
      );

      await expect(handoff.read("grant-1", 1, {})).rejects.toThrow("RESEARCH_FILE_DENIED");
      expect(authorizeReadCalled).toBe(false);
    } finally {
      db.close();
    }
  });
});
