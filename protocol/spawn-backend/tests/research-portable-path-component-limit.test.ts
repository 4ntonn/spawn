import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchGitHandoff } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256 = (text: string) =>
  "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
const digest = sha256("fixture");
// ext4 and NTFS cap a single path component at 255 bytes. A portable path
// whose total length fits the 512-byte budget can still carry one component
// no receiving filesystem can materialize, so fresh admission must refuse it
// up front instead of failing later at checkout/write time.
const AT_LIMIT = "a".repeat(251) + ".txt"; // 255 bytes
const OVER_LIMIT = "a".repeat(252) + ".txt"; // 256 bytes
const OVER_LIMIT_DIR = "d".repeat(256) + "/notes.txt";
const OVER_LIMIT_MULTIBYTE = "é".repeat(128) + ".txt"; // 260 UTF-8 bytes, 132 chars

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

describe("portable selected paths bound each component to 255 bytes", () => {
  it("rejects a 256-byte file component on fresh envelope admission", () => {
    expect(new TextEncoder().encode(OVER_LIMIT).byteLength).toBe(256);
    expect(() => wire.parseEnvelope(envelope([OVER_LIMIT]))).toThrow("RESEARCH_INVALID");
  });

  it("rejects an over-limit directory component and a multibyte over-limit component", () => {
    expect(() => wire.parseEnvelope(envelope([OVER_LIMIT_DIR]))).toThrow("RESEARCH_INVALID");
    expect(new TextEncoder().encode(OVER_LIMIT_MULTIBYTE).byteLength).toBeGreaterThan(255);
    expect(() => wire.parseEnvelope(envelope([OVER_LIMIT_MULTIBYTE]))).toThrow(
      "RESEARCH_INVALID",
    );
  });

  it("accepts a component exactly at the 255-byte limit", () => {
    expect(new TextEncoder().encode(AT_LIMIT).byteLength).toBe(255);
    expect(() => wire.parseEnvelope(envelope([AT_LIMIT, "notes.txt"]))).not.toThrow();
  });

  it("still reads a stored envelope with an over-limit component under the retained grammar", () => {
    expect(() => wire.parseRetainedEnvelope(envelope([OVER_LIMIT]))).not.toThrow();
  });

  it("rejects the over-limit component at fresh Git handoff capture selection", async () => {
    const selection = {
      ref: "sel-1",
      epoch: 1,
      state: "active",
      assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
      candidate_sha256: digest,
      author: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" },
      recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
      source: gitSource([OVER_LIMIT]),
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
