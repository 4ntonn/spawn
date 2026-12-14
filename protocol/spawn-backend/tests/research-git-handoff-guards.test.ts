import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import vm from "node:vm";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchGitHandoff, purgeResearchGitSnapshots, researchGitConsent, researchGitRevocation } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256Hex = (data: string | Uint8Array) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");

const COMMIT_BASE = "1".repeat(40);
const COMMIT_HEAD = "2".repeat(40);
const TREE_HASH = "3".repeat(40);
const BLOB_HASH = "4".repeat(40);
const FILE_BYTES = new TextEncoder().encode("hello git handoff\n");
const FILE_SHA256 = sha256Hex(FILE_BYTES);

function makeSelection(expiresAtMs = 50_000) {
  return {
    ref: "sel-1",
    epoch: 1,
    state: "active",
    assignment: { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" },
    candidate_sha256: sha256Hex("cand-1"),
    author: { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" },
    recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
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

describe("research-git-handoff clock, sparse-array, and null-input guards", () => {
  it("refuses invalid clocks in purgeResearchGitSnapshots instead of skipping tombstones or wiping active snapshots", () => {
    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    const workspace = {
      principal: { owner_id: "owner-b", project_id: "proj-b" },
      assertSqlAuthority: () => {},
      atomic: <T>(fn: () => T) => fn(),
    };
    try {
      // Seed an active unexpired snapshot at expires = 50_000.
      db.exec(`CREATE TABLE research_git_snapshots_v1(
        ref TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, expires INTEGER NOT NULL,
        revoked INTEGER NOT NULL, snapshot TEXT, manifest TEXT);
        CREATE TABLE research_git_chunks_v1(
        ref TEXT NOT NULL, path TEXT NOT NULL, position INTEGER NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(ref, path, position));`);
      const activeRef = sha256Hex("active-snap");
      db.prepare("INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)").run(
        activeRef,
        "owner-b",
        "proj-b",
        50_000,
        sha256Hex("snap-1"),
        "{}",
      );

      const revocation = {
        ref: sha256Hex("revoked-snap"),
        state: "revoked",
        recipient: { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" },
        expires_at_ms: 50_000,
      };

      for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, -1, "2026-12-01"]) {
        expect(() => purgeResearchGitSnapshots(sql, workspace, badNow as never, revocation)).toThrow(
          "RESEARCH_GIT_DENIED",
        );
      }

      // Active unexpired snapshot must remain untouched.
      const remaining = db.prepare("SELECT ref FROM research_git_snapshots_v1 WHERE ref=?").get(activeRef);
      expect(remaining).toBeTruthy();
    } finally {
      db.close();
    }
  });

  it("rejects sparse commit parents and null tree entries in artifactsRepo capture with typed errors", async () => {
    const sel = makeSelection(50_000);
    const seenCommits: unknown[] = [];
    const sparseParents = new Array(2);
    sparseParents[1] = COMMIT_BASE;

    const handoffSparse = new ResearchGitHandoff({
      wire,
      hashCanonical: sha256Hex,
      hashBytes: sha256Hex,
      resolveSelection: () => sel,
      resolveRead: () => null,
      retained: { get: async () => null, putIfAbsent: async () => {} },
      now: () => 1000,
      artifactsRepo: {
        info: async () => ({ id: "repo-1" }),
        readCommit: async (h: unknown) => {
          seenCommits.push(h);
          if (h === COMMIT_HEAD) return { hash: COMMIT_HEAD, treeHash: TREE_HASH, parents: sparseParents };
          return { hash: COMMIT_BASE, treeHash: TREE_HASH, parents: [] };
        },
        readTree: async () => [],
        readBlob: async () => new Blob([FILE_BYTES]),
      },
    });
    await expect(handoffSparse.capture("sel-1", 1, {})).rejects.toThrow("RESEARCH_GIT_REVISION");
    expect(seenCommits).not.toContain(undefined);

    const handoffNullTreeEntry = new ResearchGitHandoff({
      wire,
      hashCanonical: sha256Hex,
      hashBytes: sha256Hex,
      resolveSelection: () => sel,
      resolveRead: () => null,
      retained: { get: async () => null, putIfAbsent: async () => {} },
      now: () => 1000,
      artifactsRepo: {
        info: async () => ({ id: "repo-1" }),
        readCommit: async (h: string) => ({
          hash: h,
          treeHash: TREE_HASH,
          parents: h === COMMIT_HEAD ? [COMMIT_BASE] : [],
        }),
        readTree: async () => [null, { name: "notes.txt", type: "blob", mode: "100644", hash: BLOB_HASH }],
        readBlob: async () => new Blob([FILE_BYTES]),
      },
    });
    await expect(handoffNullTreeEntry.capture("sel-1", 1, {})).rejects.toThrow("RESEARCH_GIT_FILES");
  });

  it("accepts a 64-hex (SHA-256 repo) pin in artifactsRepo capture instead of rejecting it as a revision", async () => {
    const base64 = "1".repeat(64);
    const head64 = "2".repeat(64);
    const tree64 = "3".repeat(64);
    const blob64 = "4".repeat(64);
    const sel = makeSelection(50_000);
    sel.source.base = base64;
    sel.source.commit = head64;
    sel.source.tree = tree64;
    const store = new Map<string, unknown>();
    const handoff = new ResearchGitHandoff({
      wire,
      hashCanonical: sha256Hex,
      hashBytes: sha256Hex,
      resolveSelection: () => sel,
      resolveRead: () => null,
      retained: {
        get: async (k: string) => store.get(k) ?? null,
        putIfAbsent: async (k: string, v: unknown) => {
          if (!store.has(k)) store.set(k, v);
        },
      },
      now: () => 1000,
      artifactsRepo: {
        info: async () => ({ id: "repo-1" }),
        readCommit: async (h: string) => ({
          hash: h,
          treeHash: tree64,
          parents: h === head64 ? [base64] : [],
        }),
        readTree: async () => [{ name: "notes.txt", type: "blob", mode: "100644", hash: blob64 }],
        readBlob: async () => new Blob([FILE_BYTES]),
      },
    });
    await expect(handoff.capture("sel-1", 1, {})).resolves.toMatchObject({
      candidate_sha256: sel.candidate_sha256,
    });
  });

  it("rejects negative clocks in capture/consent and null root/revocation inputs with typed errors", async () => {
    const db = new DatabaseSync(":memory:");
    const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
    try {
      // Negative clock in ResearchGitHandoff.capture must fail closed instead of accepting expired selection
      const expiredSel = makeSelection(0);
      const handoff = new ResearchGitHandoff({
        wire,
        hashCanonical: sha256Hex,
        hashBytes: sha256Hex,
        resolveSelection: () => expiredSel,
        resolveRead: () => null,
        retained: { get: async () => null, putIfAbsent: async () => {} },
        readRevision: async () => {
          throw new Error("should not read on negative clock");
        },
        now: () => -1,
      });
      await expect(handoff.capture("sel-1", 1, {})).rejects.toThrow("RESEARCH_GIT_DENIED");

      // Null root in researchGitConsent fails closed with RESEARCH_GIT_ROOT instead of raw TypeError
      expect(() =>
        researchGitConsent(
          { sql, canonicalJson: wire.canonicalJson, hash: sha256Hex, now: () => 1000, principal: {}, root: null as never },
          { operation: "offer", spec: {} },
        ),
      ).toThrow("RESEARCH_GIT_ROOT");

      // Null params in researchGitRevocation fails closed with RESEARCH_GIT_COMMAND instead of raw TypeError
      db.exec(`CREATE TABLE research_git_consents_v1(
        exchange_id TEXT PRIMARY KEY, ref TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL,
        expires INTEGER NOT NULL, offered INTEGER NOT NULL, accepted INTEGER NOT NULL, revoked INTEGER NOT NULL)`);
      expect(() => researchGitRevocation(sql, null as never)).toThrow("RESEARCH_GIT_COMMAND");
    } finally {
      db.close();
    }
  });

  it("refuses Windows-rewritten colon and trailing-dot/space file paths", async () => {
    const badPaths = [
      "C:/x",
      "file.txt:stream",
      ".. ",
      ".git.",
      "...",
      "dir./notes.txt",
      "dir /notes.txt",
      // Reserved device-name stems and characters Windows forbids in names.
      "CON",
      "con.txt",
      "dir/NUL",
      "COM1",
      "a<b.txt",
      "a|b.txt",
      "a?b.txt",
      "a*b.txt",
    ];
    for (const badPath of badPaths) {
      const sel = makeSelection(50_000);
      sel.source.files = [{ path: badPath, sha256: FILE_SHA256, size_bytes: FILE_BYTES.byteLength }];
      const handoff = new ResearchGitHandoff({
        wire,
        hashCanonical: sha256Hex,
        hashBytes: sha256Hex,
        resolveSelection: () => sel,
        resolveRead: () => null,
        retained: { get: async () => null, putIfAbsent: async () => {} },
        readRevision: async () => ({
          base: COMMIT_BASE,
          commit: COMMIT_HEAD,
          tree: TREE_HASH,
          blobs: new Map([[badPath, FILE_BYTES]]),
        }),
        now: () => 1000,
      });
      await expect(handoff.capture("sel-1", 1, {})).rejects.toThrow("RESEARCH_GIT_SOURCE");
    }

    // Paths differing only by case are one file to a case-insensitive reader.
    {
      const sel = makeSelection(50_000);
      sel.source.files = [
        { path: "Notes.txt", sha256: FILE_SHA256, size_bytes: FILE_BYTES.byteLength },
        { path: "notes.txt", sha256: FILE_SHA256, size_bytes: FILE_BYTES.byteLength },
      ];
      const handoff = new ResearchGitHandoff({
        wire,
        hashCanonical: sha256Hex,
        hashBytes: sha256Hex,
        resolveSelection: () => sel,
        resolveRead: () => null,
        retained: { get: async () => null, putIfAbsent: async () => {} },
        readRevision: async () => ({
          base: COMMIT_BASE,
          commit: COMMIT_HEAD,
          tree: TREE_HASH,
          blobs: new Map(),
        }),
        now: () => 1000,
      });
      await expect(handoff.capture("sel-1", 1, {})).rejects.toThrow("RESEARCH_GIT_SOURCE");
    }

    for (const goodPath of [".gitignore", "..foo", "x.git", "console.txt", "com10.txt"]) {
      const sel = makeSelection(50_000);
      sel.source.files = [{ path: goodPath, sha256: FILE_SHA256, size_bytes: FILE_BYTES.byteLength }];
      const store = new Map<string, unknown>();
      const handoff = new ResearchGitHandoff({
        wire,
        hashCanonical: sha256Hex,
        hashBytes: sha256Hex,
        resolveSelection: () => sel,
        resolveRead: () => null,
        retained: {
          get: async (k: string) => store.get(k) ?? null,
          putIfAbsent: async (k: string, v: unknown) => {
            if (!store.has(k)) store.set(k, v);
          },
        },
        readRevision: async () => ({
          repo_ref: "repo-1",
          base: COMMIT_BASE,
          commit: COMMIT_HEAD,
          tree: TREE_HASH,
          ancestor_verified: true,
          files: [{ path: goodPath, mode: "100644", bytes: FILE_BYTES }],
        }),
        now: () => 1000,
      });
      await expect(handoff.capture("sel-1", 1, {})).resolves.toMatchObject({
        candidate_sha256: sel.candidate_sha256,
      });
    }
  });

  it("snapshots Uint8Array file bytes fail-closed against detached, out-of-bounds resized, revoked Proxy, and TOCTOU buffers while accepting cross-realm Uint8Array", async () => {
    type ResizableArrayBuffer = ArrayBuffer & { resize(n: number): void };
    const ResizableArrayBufferCtor = ArrayBuffer as unknown as new (
      len: number,
      opts?: { maxByteLength: number },
    ) => ResizableArrayBuffer;

    const ab = new ArrayBuffer(FILE_BYTES.byteLength) as ArrayBuffer & { transfer(): ArrayBuffer };
    const detached = new Uint8Array(ab);
    ab.transfer();

    const rab = new ResizableArrayBufferCtor(FILE_BYTES.byteLength, { maxByteLength: 64 });
    const oobResized = new Uint8Array(rab, 0, FILE_BYTES.byteLength);
    rab.resize(2);

    const { proxy: revoked, revoke } = Proxy.revocable(new Uint8Array(FILE_BYTES), {});
    revoke();

    for (const badBytes of [detached, oobResized, revoked, new Uint16Array([1, 2])]) {
      const sel = makeSelection(50_000);
      const handoff = new ResearchGitHandoff({
        wire,
        hashCanonical: sha256Hex,
        hashBytes: sha256Hex,
        resolveSelection: () => sel,
        resolveRead: () => null,
        retained: { get: async () => null, putIfAbsent: async () => {} },
        readRevision: async () => ({
          repo_ref: "repo-1",
          base: COMMIT_BASE,
          commit: COMMIT_HEAD,
          tree: TREE_HASH,
          ancestor_verified: true,
          files: [{ path: "notes.txt", mode: "100644", bytes: badBytes }],
        }),
        now: () => 1000,
      });
      await expect(handoff.capture("sel-1", 1, {})).rejects.toThrow("RESEARCH_GIT_FILES");
    }

    // Cross-realm Uint8Array must be accepted and snapshotted before hashBytes runs.
    const sel = makeSelection(50_000);
    const liveBytes = vm.runInNewContext(`new Uint8Array(${JSON.stringify([...FILE_BYTES])})`);
    const store = new Map<string, { files: Array<{ path: string; bytes: Uint8Array }> }>();
    let storedRecord: { files: Array<{ path: string; bytes: Uint8Array }> } | null = null;
    const handoff = new ResearchGitHandoff({
      wire,
      hashCanonical: sha256Hex,
      hashBytes: (bytes: Uint8Array) => {
        // Mutating the caller's live buffer during hashing must not alter the retained snapshot.
        liveBytes[0] ^= 0xff;
        return sha256Hex(bytes);
      },
      resolveSelection: () => sel,
      resolveRead: () => null,
      retained: {
        get: async (k: string) => store.get(k) ?? null,
        putIfAbsent: async (k: string, v: { files: Array<{ path: string; bytes: Uint8Array }> }) => {
          if (!store.has(k)) store.set(k, v);
          storedRecord = v;
        },
      },
      readRevision: async () => ({
        repo_ref: "repo-1",
        base: COMMIT_BASE,
        commit: COMMIT_HEAD,
        tree: TREE_HASH,
        ancestor_verified: true,
        files: [{ path: "notes.txt", mode: "100644", bytes: liveBytes }],
      }),
      now: () => 1000,
    });
    await expect(handoff.capture("sel-1", 1, {})).resolves.toMatchObject({
      candidate_sha256: sel.candidate_sha256,
    });
    expect(Buffer.from(storedRecord!.files[0].bytes)).toEqual(Buffer.from(FILE_BYTES));
  });

  it("fails closed with RESEARCH_GIT_DENIED on zero, non-callable, or throwing clocks in ResearchGitHandoff", async () => {
    const sel = makeSelection(50_000);
    const makeHandoff = (clock: unknown) =>
      new ResearchGitHandoff({
        wire,
        hashCanonical: sha256Hex,
        hashBytes: sha256Hex,
        resolveSelection: () => sel,
        resolveRead: () => null,
        retained: { get: async () => null, putIfAbsent: async () => {} },
        readRevision: async () => ({
          repo_ref: "repo-1",
          base: COMMIT_BASE,
          commit: COMMIT_HEAD,
          tree: TREE_HASH,
          ancestor_verified: true,
          files: [{ path: "notes.txt", mode: "100644", bytes: FILE_BYTES }],
        }),
        now: clock as () => number,
      });

    await expect(makeHandoff(() => 0).capture("sel-1", 1, {})).rejects.toThrow(
      "RESEARCH_GIT_DENIED",
    );
    await expect(
      makeHandoff(() => {
        throw new Error("clock unavailable");
      }).capture("sel-1", 1, {}),
    ).rejects.toThrow("RESEARCH_GIT_DENIED");
    await expect(makeHandoff("not-a-function").capture("sel-1", 1, {})).rejects.toThrow(
      "RESEARCH_GIT_DENIED",
    );
  });
});
