import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchGitHandoff } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256 = (text: string) =>
  "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
const digest = sha256("fixture");
// Windows reserves more device spellings than CON/PRN/AUX/NUL/COM1-9/LPT1-9:
// the superscript forms COM¹/COM²/COM³ and LPT¹/LPT²/LPT³ name the same
// devices, and CONIN$/CONOUT$ are the console input/output devices. A fresh
// portable path carrying one of those stems is accepted today, then cannot
// be materialized on a Windows receiving filesystem.
const RESERVED = [
  "COM¹",
  "COM².txt",
  "com³",
  "LPT¹",
  "LPT².log",
  "lpt³",
  "dir/COM¹.txt",
  "CONIN$",
  "CONOUT$.txt",
  "conin$",
];
const NEAR_MISS = ["COM0", "COM10", "CONSOLE.txt", "CONIN", "CONIN$X", "auxiliary.txt", "notes.txt"];

function gitSource(paths: string[]) {
  return {
    kind: "git",
    repo_ref: "repo-1",
    base: "1".repeat(40),
    commit: "2".repeat(40),
    tree: "3".repeat(40),
    files: paths.map((path) => ({ path, sha256: digest, size_bytes: 1 })),
  };
}

function envelope(paths: string[]) {
  const payload = {
    kind: "request",
    purpose: "research",
    question_sha256: digest,
    input: gitSource(paths),
    capability: null,
    budget: {
      mode: "external_self",
      payer_ref: "owner-a",
      cap_micro_usd: null,
      authorization_ref: null,
    },
    parent_thread: null,
  };
  return {
    version: wire.VERSION,
    assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
    source: { room_ref: "room-a", project_ref: "project-a" },
    target: { room_ref: "room-b", project_ref: "project-b" },
    actor: { principal_ref: "owner-a", installation_ref: null, agent_ref: "agent-a" },
    message_id: "msg-1",
    thread_id: "thread-1",
    reply_to: null,
    sequence: 1,
    original_key: "orig-1",
    grant: { ref: "grant-1", epoch: 1 },
    disclosure: {
      decision_ref: "decision-1",
      policy_sha256: digest,
      purpose: "research",
      recipient: { room_ref: "room-b", project_ref: "project-b" },
    },
    expires_at_ms: 1000,
    payload,
    payload_sha256: sha256(wire.canonicalJson(payload)),
  };
}

describe("portable selected paths refuse every Windows reserved device name", () => {
  it("rejects superscript COM/LPT and CONIN$/CONOUT$ stems on fresh envelope admission", () => {
    for (const path of RESERVED) {
      expect(() => wire.parseEnvelope(envelope([path])), path).toThrow("RESEARCH_INVALID");
    }
  });

  it("still accepts near-miss names that are not reserved devices", () => {
    expect(() => wire.parseEnvelope(envelope(NEAR_MISS))).not.toThrow();
  });

  it("still reads a stored envelope with a superscript device stem under the retained grammar", () => {
    expect(() => wire.parseRetainedEnvelope(envelope(["COM¹.txt"]))).not.toThrow();
  });

  it("rejects a CONOUT$ stem at fresh Git handoff capture selection", async () => {
    const selection = {
      ref: "sel-1",
      epoch: 1,
      state: "active",
      assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
      candidate_sha256: digest,
      author: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" },
      recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
      source: gitSource(["CONOUT$.txt"]),
      policy_sha256: digest,
      expires_at_ms: 50_000,
      retain_until_ms: 50_000,
    };
    const handoff = new ResearchGitHandoff({
      wire,
      hashCanonical: sha256,
      hashBytes: () => digest,
      resolveSelection: () => selection,
      resolveRead: () => null,
      readRevision: async () => {
        throw new Error("reader must not run for a refused selection");
      },
      retained: { get: async () => null, putIfAbsent: async () => {} },
      now: () => 10,
    });
    await expect(handoff.capture("sel-1", 1, {})).rejects.toThrow("RESEARCH_GIT_SOURCE");
  });
});
