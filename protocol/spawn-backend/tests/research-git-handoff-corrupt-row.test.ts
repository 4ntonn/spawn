import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { nativeResearchGitHandoff, researchGitRevocation } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256Hex = (data: string | Uint8Array): string =>
  "sha256:" + createHash("sha256").update(data).digest("hex");

const COMMIT_BASE = "1".repeat(40);
const COMMIT_HEAD = "2".repeat(40);
const TREE_HASH = "3".repeat(40);
const FILE_BYTES = new TextEncoder().encode("hello git handoff\n");
const FILE_SHA256 = sha256Hex(FILE_BYTES);

function makeSelection(expiresAtMs = 50_000) {
  return {
    ref: "sel-1",
    epoch: 1,
    state: "active",
    assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
    candidate_sha256: sha256Hex("cand-1"),
    author: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a", revision: 1 },
    recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b", revision: 1 },
    source: {
      kind: "git",
      repo_ref: "repo-1",
      base: COMMIT_BASE,
      commit: COMMIT_HEAD,
      tree: TREE_HASH,
      files: [{ path: "notes.txt", sha256: FILE_SHA256, size_bytes: FILE_BYTES.byteLength }],
    },
    policy_sha256: sha256Hex("pol-1"),
    expires_at_ms: expiresAtMs,
    retain_until_ms: expiresAtMs,
  };
}

function makeSql() {
  const db = new DatabaseSync(":memory:");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sql: any = { exec: (q: string, ...p: any[]) => db.prepare(q).all(...p) };
  return { db, sql };
}

describe("research-git-handoff corrupt stored rows", () => {
  it("reports an unparsable stored revocation recipient as RESEARCH_GIT_CORRUPT", () => {
    const { db, sql } = makeSql();
    try {
      db.exec(`CREATE TABLE research_git_consents_v1(
        exchange_id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
        expires INTEGER NOT NULL, offered INTEGER NOT NULL, accepted INTEGER NOT NULL, revoked INTEGER NOT NULL)`);
      const exchangeId = sha256Hex("exchange-1");
      db.prepare("INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,0,0,1)").run(
        exchangeId,
        "ref-1",
        "not json{",
        50_000,
      );
      expect(() => researchGitRevocation(sql, { exchange_id: exchangeId })).toThrow(
        "RESEARCH_GIT_CORRUPT",
      );
    } finally {
      db.close();
    }
  });

  it("still returns a sound stored revocation", () => {
    const { db, sql } = makeSql();
    try {
      db.exec(`CREATE TABLE research_git_consents_v1(
        exchange_id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
        expires INTEGER NOT NULL, offered INTEGER NOT NULL, accepted INTEGER NOT NULL, revoked INTEGER NOT NULL)`);
      const exchangeId = sha256Hex("exchange-1");
      const recipient = { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" };
      db.prepare("INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,0,0,1)").run(
        exchangeId,
        "ref-1",
        wire.canonicalJson(recipient),
        50_000,
      );
      expect(researchGitRevocation(sql, { exchange_id: exchangeId })).toEqual({
        ref: "ref-1",
        state: "revoked",
        recipient,
        expires_at_ms: 50_000,
      });
    } finally {
      db.close();
    }
  });

  it("passes a parsable non-object stored revocation recipient through instead of blocking the revoke", () => {
    // Regression guard (review of #389): the cross-workspace revoke runs
    // researchGitRevocation inside the same transaction that marks the
    // exchange revoked, so throwing here rolls the whole revoke back. On
    // main a stored `null`/`5`/`[]` recipient revokes fine (the purge
    // afterwards fails the tenant check exactly as it does there), so this
    // function must not throw for any row that JSON-parses.
    const { db, sql } = makeSql();
    try {
      db.exec(`CREATE TABLE research_git_consents_v1(
        exchange_id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
        expires INTEGER NOT NULL, offered INTEGER NOT NULL, accepted INTEGER NOT NULL, revoked INTEGER NOT NULL)`);
      for (const [i, stored] of ["null", "5", "[]"].entries()) {
        const exchangeId = sha256Hex(`exchange-${i}`);
        db.prepare("INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,0,0,1)").run(
          exchangeId,
          `ref-${i}`,
          stored,
          50_000,
        );
        expect(researchGitRevocation(sql, { exchange_id: exchangeId })).toEqual({
          ref: `ref-${i}`,
          state: "revoked",
          recipient: JSON.parse(stored),
          expires_at_ms: 50_000,
        });
      }
    } finally {
      db.close();
    }
  });

  it("reports an unparsable stored retained manifest as RESEARCH_GIT_RETAINED", async () => {
    // Note: #384 landed RESEARCH_GIT_RETAINED for this path while this PR
    // was open; this test now pins that behavior (was RESEARCH_GIT_CORRUPT).
    const { db, sql } = makeSql();
    try {
      const sel = makeSelection(50_000);
      const ref = sha256Hex("ref-1");
      const key = sha256Hex("snap-1");
      const grant = {
        ref,
        epoch: 1,
        state: "active",
        assignment: sel.assignment,
        candidate_sha256: sel.candidate_sha256,
        recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
        snapshot_sha256: key,
        expires_at_ms: 50_000,
        source: sel.source,
      };
      const host = {
        sql,
        workspace: {
          principal: { owner_id: "owner-b", project_id: "proj-b" },
          assertSqlAuthority: () => {},
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          readWithSession: (_b: any, fn: () => unknown) => fn(),
          nowTimestamp: () => 1000,
        },
        rooms: {
          principal: { owner_id: "owner-b", project_id: "proj-b" },
          assertSqlAuthority: () => {},
          get: (room_id: string) => ({
            owner_id: "owner-b",
            project_id: "proj-b",
            room_id,
            revision: 1,
            kind: "research",
            visibility: "public",
            privacy: false,
            workspace_access_policy: "open",
          }),
        },
        wire,
        hash: sha256Hex,
        hashBytes: sha256Hex,
        pullConsent: async () => structuredClone(grant),
        availableRepo: { author: sel.author, source: sel.source },
      };
      db.exec(`CREATE TABLE research_git_snapshots_v1(
        ref TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, expires INTEGER NOT NULL,
        revoked INTEGER NOT NULL, snapshot TEXT, manifest TEXT);
        CREATE TABLE research_git_chunks_v1(
        ref TEXT NOT NULL, path TEXT NOT NULL, position INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(ref, path, position));`);
      db.prepare("INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)").run(
        ref,
        "owner-b",
        "proj-b",
        50_000,
        key,
        "not json{",
      );
      const cmd = { operation: "read", spec: { ...sel, version: "spawn.research.git-grant.v1" } };
      await expect(
        nativeResearchGitHandoff(
          host,
          { scope: { owner_id: "owner-b", project_id: "proj-b" } },
          cmd,
        ),
      ).rejects.toThrow("RESEARCH_GIT_RETAINED");
    } finally {
      db.close();
    }
  });

  it("returns null when the requested revocation ref does not match the stored row", () => {
    // Regression guard (re-review of #389): the `ref` mismatch check in
    // researchGitRevocation has no covering test. A mismatched ref must
    // yield null (no revocation for that ref), not the stored row.
    const { db, sql } = makeSql();
    try {
      db.exec(`CREATE TABLE research_git_consents_v1(
        exchange_id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
        expires INTEGER NOT NULL, offered INTEGER NOT NULL, accepted INTEGER NOT NULL, revoked INTEGER NOT NULL)`);
      const recipient = { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" };
      const exchangeId = sha256Hex("exchange-1");
      db.prepare("INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,0,0,1)").run(
        exchangeId,
        "ref-1",
        wire.canonicalJson(recipient),
        50_000,
      );
      expect(
        researchGitRevocation(sql, { exchange_id: exchangeId, ref: sha256Hex("ref-other") }),
      ).toBeNull();
      // Positive control: a matching dig-shaped ref still returns the row.
      const exchangeId2 = sha256Hex("exchange-2");
      const matchingRef = sha256Hex("ref-2");
      db.prepare("INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,0,0,1)").run(
        exchangeId2,
        matchingRef,
        wire.canonicalJson(recipient),
        50_000,
      );
      expect(
        researchGitRevocation(sql, { exchange_id: exchangeId2, ref: matchingRef }),
      ).toEqual({
        ref: matchingRef,
        state: "revoked",
        recipient,
        expires_at_ms: 50_000,
      });
    } finally {
      db.close();
    }
  });

  it("reports a parsable non-object stored retained manifest as RESEARCH_GIT_RETAINED", async () => {
    // Regression guard (re-review of #389): the manifest object check in
    // retained.get has no covering test. A stored `null`/`7`/`[]`/`"str"`
    // parses fine but is not a manifest object, so it must fail with
    // RESEARCH_GIT_RETAINED (behavior landed by #384), not flow on into
    // source() as a bogus manifest.
    const { db, sql } = makeSql();
    try {
      const sel = makeSelection(50_000);
      const key = sha256Hex("snap-1");
      for (const [i, stored] of ["null", "7", "[]", '"str"'].entries()) {
        const ref = sha256Hex(`ref-${i}`);
        const grant = {
          ref,
          epoch: 1,
          state: "active",
          assignment: sel.assignment,
          candidate_sha256: sel.candidate_sha256,
          recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
          snapshot_sha256: key,
          expires_at_ms: 50_000,
          source: sel.source,
        };
        const host = {
          sql,
          workspace: {
            principal: { owner_id: "owner-b", project_id: "proj-b" },
            assertSqlAuthority: () => {},
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            readWithSession: (_b: any, fn: () => unknown) => fn(),
            nowTimestamp: () => 1000,
          },
          rooms: {
            principal: { owner_id: "owner-b", project_id: "proj-b" },
            assertSqlAuthority: () => {},
            get: (room_id: string) => ({
              owner_id: "owner-b",
              project_id: "proj-b",
              room_id,
              revision: 1,
              kind: "research",
              visibility: "public",
              privacy: false,
              workspace_access_policy: "open",
            }),
          },
          wire,
          hash: sha256Hex,
          hashBytes: sha256Hex,
          pullConsent: async () => structuredClone(grant),
          availableRepo: { author: sel.author, source: sel.source },
        };
        db.exec(`CREATE TABLE IF NOT EXISTS research_git_snapshots_v1(
          ref TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, expires INTEGER NOT NULL,
          revoked INTEGER NOT NULL, snapshot TEXT, manifest TEXT);
          CREATE TABLE IF NOT EXISTS research_git_chunks_v1(
          ref TEXT NOT NULL, path TEXT NOT NULL, position INTEGER NOT NULL, bytes BLOB NOT NULL,
          PRIMARY KEY(ref, path, position));`);
        db.prepare("INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)").run(
          ref,
          "owner-b",
          "proj-b",
          50_000,
          key,
          stored,
        );
        const cmd = { operation: "read", spec: { ...sel, version: "spawn.research.git-grant.v1" } };
        await expect(
          nativeResearchGitHandoff(
            host,
            { scope: { owner_id: "owner-b", project_id: "proj-b" } },
            cmd,
          ),
        ).rejects.toThrow("RESEARCH_GIT_RETAINED");
      }
    } finally {
      db.close();
    }
  });

  it("still reads a sound stored retained manifest", async () => {
    const { db, sql } = makeSql();
    try {
      const sel = makeSelection(50_000);
      const ref = sha256Hex("ref-1");
      const manifest = {
        version: "spawn.research.git-snapshot.v1",
        selection_ref: sel.ref,
        selection_epoch: sel.epoch,
        assignment: sel.assignment,
        candidate_sha256: sel.candidate_sha256,
        // The stored manifest carries room-scoped addresses (no revision);
        // the command spec keeps the revision, which current() checks.
        author: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" },
        recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
        source: sel.source,
        policy_sha256: sel.policy_sha256,
        retain_until_ms: sel.retain_until_ms,
      };
      const key = sha256Hex(wire.canonicalJson(manifest));
      const grant = {
        ref,
        epoch: 1,
        state: "active",
        assignment: sel.assignment,
        candidate_sha256: sel.candidate_sha256,
        recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
        snapshot_sha256: key,
        expires_at_ms: 50_000,
        source: sel.source,
      };
      const host = {
        sql,
        workspace: {
          principal: { owner_id: "owner-b", project_id: "proj-b" },
          assertSqlAuthority: () => {},
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          readWithSession: (_b: any, fn: () => unknown) => fn(),
          nowTimestamp: () => 1000,
        },
        rooms: {
          principal: { owner_id: "owner-b", project_id: "proj-b" },
          assertSqlAuthority: () => {},
          get: (room_id: string) => ({
            owner_id: "owner-b",
            project_id: "proj-b",
            room_id,
            revision: 1,
            kind: "research",
            visibility: "public",
            privacy: false,
            workspace_access_policy: "open",
          }),
        },
        wire,
        hash: sha256Hex,
        hashBytes: sha256Hex,
        pullConsent: async () => structuredClone(grant),
        availableRepo: { author: sel.author, source: sel.source },
      };
      db.exec(`CREATE TABLE research_git_snapshots_v1(
        ref TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, expires INTEGER NOT NULL,
        revoked INTEGER NOT NULL, snapshot TEXT, manifest TEXT);
        CREATE TABLE research_git_chunks_v1(
        ref TEXT NOT NULL, path TEXT NOT NULL, position INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(ref, path, position));`);
      db.prepare("INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)").run(
        ref,
        "owner-b",
        "proj-b",
        50_000,
        key,
        wire.canonicalJson(manifest),
      );
      db.prepare("INSERT INTO research_git_chunks_v1 VALUES(?,?,?,?)").run(
        ref,
        "notes.txt",
        0,
        FILE_BYTES,
      );
      const cmd = { operation: "read", spec: { ...sel, version: "spawn.research.git-grant.v1" } };
      const result = await nativeResearchGitHandoff(
        host,
        { scope: { owner_id: "owner-b", project_id: "proj-b" } },
        cmd,
      );
      expect(result.snapshot_sha256).toBe(key);
      expect(result.candidate_sha256).toBe(sel.candidate_sha256);
      expect(result.files).toHaveLength(1);
      expect(result.files[0].path).toBe("notes.txt");
      expect(Buffer.from(result.files[0].bytes).toString()).toBe("hello git handoff\n");
    } finally {
      db.close();
    }
  });
});
