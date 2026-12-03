import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { nativeResearchGitHandoff } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256 = (data: string | Uint8Array) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");

const principal = { owner_id: "owner-b", project_id: "proj-b" };
const author = { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" };
const recipient = { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b", revision: 1 };
const assignment = { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" };
const fileBytes = new TextEncoder().encode("hello git handoff\n");
const source = {
  kind: "git",
  repo_ref: "repo-1",
  base: "1".repeat(40),
  commit: "2".repeat(40),
  tree: "3".repeat(40),
  files: [{ path: "notes.txt", sha256: sha256(fileBytes), size_bytes: fileBytes.byteLength }],
};
const ref = sha256("selection");
const selection = {
  ref,
  epoch: 1,
  state: "active",
  assignment,
  candidate_sha256: sha256("candidate"),
  author,
  recipient: { owner_id: recipient.owner_id, project_id: recipient.project_id, room_id: recipient.room_id },
  source,
  policy_sha256: sha256("policy"),
  expires_at_ms: 50_000,
  retain_until_ms: 50_000,
};
const manifest = {
  version: "spawn.research.git-snapshot.v1",
  selection_ref: ref,
  selection_epoch: 1,
  assignment,
  candidate_sha256: selection.candidate_sha256,
  author,
  recipient: selection.recipient,
  source,
  policy_sha256: selection.policy_sha256,
  retain_until_ms: selection.retain_until_ms,
};
const snapshot = sha256(wire.canonicalJson(manifest));

function readRetained(storedManifest: string) {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  sql.exec(
    "CREATE TABLE research_git_snapshots_v1(ref TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL,snapshot TEXT,manifest TEXT)",
  );
  sql.exec(
    "CREATE TABLE research_git_chunks_v1(ref TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(ref,path,position))",
  );
  sql.exec(
    "INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)",
    ref,
    principal.owner_id,
    principal.project_id,
    selection.retain_until_ms,
    snapshot,
    storedManifest,
  );
  sql.exec("INSERT INTO research_git_chunks_v1 VALUES(?,?,?,?)", ref, "notes.txt", 0, fileBytes);
  const authority = { assertSqlAuthority: () => {}, principal };
  const host = {
    sql,
    workspace: { ...authority, nowTimestamp: () => 1000, readWithSession: (_b: unknown, fn: () => unknown) => fn() },
    rooms: {
      ...authority,
      get: () => ({
        project_id: principal.project_id,
        room_id: recipient.room_id,
        revision: recipient.revision,
        kind: "research",
        visibility: "public",
        privacy: false,
        workspace_access_policy: "members",
      }),
    },
    wire,
    hash: (s: string) => sha256(s),
    hashBytes: (b: Uint8Array) => sha256(b),
    availableRepo: { author, source, open: () => { throw Error("not opened on read"); } },
    pullConsent: async () => selection,
    scheduleCleanup: async () => {},
  };
  const result = nativeResearchGitHandoff(host, { scope: principal }, { operation: "read", spec: { author, recipient, source } });
  return result.finally(() => db.close());
}

describe("research-git-handoff retained manifest", () => {
  it("reads a sound retained snapshot", async () => {
    const out = await readRetained(wire.canonicalJson(manifest));
    expect(out.snapshot_sha256).toBe(snapshot);
    expect(out.files[0].bytes).toEqual(fileBytes);
  });

  it("refuses a damaged retained manifest with RESEARCH_GIT_RETAINED", async () => {
    for (const stored of ["{not valid json", "null", "[]", "7"]) {
      await expect(readRetained(stored)).rejects.toThrow("RESEARCH_GIT_RETAINED");
    }
  });
});
