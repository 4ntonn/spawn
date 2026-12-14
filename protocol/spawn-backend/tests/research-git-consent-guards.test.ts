import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { researchGitConsent } from "../src/core/research-git-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256Hex = (data: string) =>
  "sha256:" + createHash("sha256").update(data).digest("hex");

function makeContext() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  const author = { owner_id: "owner-a", project_id: "proj-a", room_id: "room-a" };
  const recipient = { owner_id: "owner-b", project_id: "proj-b", room_id: "room-b" };
  const assignment = { agenda_id: "ag-1", question_id: "q-1", assignment_id: "as-1" };
  const exchangeId = sha256Hex("exchange-1");
  const root = {
    exchange_id: exchangeId,
    acceptance_sha256: sha256Hex("accept-1"),
    assignment,
    author,
    recipient,
    expires_at_ms: 50_000,
    active: true,
  };
  const validSpec = {
    version: "spawn.research.git-grant.v1",
    exchange_id: exchangeId,
    assignment,
    author,
    recipient,
    candidate_sha256: sha256Hex("cand-1"),
    source: {
      kind: "git",
      repo_ref: "repo-1",
      base: "1".repeat(40),
      commit: "2".repeat(40),
      tree: "3".repeat(40),
      files: [{ path: "notes.txt", sha256: sha256Hex("hello"), size_bytes: 5 }],
    },
    expires_at_ms: 40_000,
  };
  const ctx = {
    sql,
    canonicalJson: wire.canonicalJson,
    hash: sha256Hex,
    now: () => 1_000,
    principal: { owner_id: "owner-a", project_id: "proj-a" },
    root,
  };
  return { db, ctx, validSpec };
}

describe("researchGitConsent command and selection canonicalization guards", () => {
  it("normalizes non-canonical spec.assignment/author/recipient and throwing/revoked spec to RESEARCH_GIT_SELECTION", () => {
    const { db, ctx, validSpec } = makeContext();
    try {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const throwingField = Object.defineProperty({}, "agenda_id", {
        enumerable: true,
        get() {
          throw new TypeError("getter failed");
        },
      });
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();

      for (const badSpec of [
        { ...validSpec, assignment: { agenda_id: undefined, question_id: "q-1", assignment_id: "as-1" } },
        { ...validSpec, assignment: { agenda_id: Number.NaN, question_id: "q-1", assignment_id: "as-1" } },
        { ...validSpec, assignment: circular },
        { ...validSpec, author: throwingField },
        { ...validSpec, recipient: revocable.proxy },
        { ...validSpec, assignment: { agenda_id: "\ud800", question_id: "q-1", assignment_id: "as-1" } },
        revocable.proxy,
      ]) {
        expect(() => researchGitConsent(ctx, { operation: "offer", spec: badSpec })).toThrow(
          "RESEARCH_GIT_SELECTION",
        );
      }
    } finally {
      db.close();
    }
  });

  it("normalizes revoked proxy or throwing-getter commands to RESEARCH_GIT_COMMAND and reads cmd fields once", () => {
    const { db, ctx, validSpec } = makeContext();
    try {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      const throwingCmd = Object.defineProperty(
        { spec: validSpec },
        "operation",
        {
          enumerable: true,
          get() {
            throw new TypeError("op getter failed");
          },
        },
      );

      expect(() => researchGitConsent(ctx, revocable.proxy)).toThrow("RESEARCH_GIT_COMMAND");
      expect(() => researchGitConsent(ctx, throwingCmd)).toThrow("RESEARCH_GIT_COMMAND");

      let opReads = 0;
      let specReads = 0;
      const singleReadCmd = {
        get operation() {
          opReads++;
          if (opReads > 1) throw new Error("operation read twice");
          return "offer";
        },
        get spec() {
          specReads++;
          if (specReads > 1) throw new Error("spec read twice");
          return validSpec;
        },
      };
      const res = researchGitConsent(ctx, singleReadCmd);
      expect(res.state).toBe("pending");
      expect(opReads).toBe(1);
      expect(specReads).toBe(1);
    } finally {
      db.close();
    }
  });

  it("normalizes revoked proxy and throwing getters inside spec.source to RESEARCH_GIT_SOURCE while preserving RESEARCH_GIT_SIZE", () => {
    const { db, ctx, validSpec } = makeContext();
    try {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();

      const throwingKindSource = {
        repo_ref: validSpec.source.repo_ref,
        base: validSpec.source.base,
        commit: validSpec.source.commit,
        tree: validSpec.source.tree,
        files: validSpec.source.files,
      };
      Object.defineProperty(throwingKindSource, "kind", {
        enumerable: true,
        get() {
          throw new TypeError("kind getter failed");
        },
      });

      const throwingPathFile = {
        sha256: validSpec.source.files[0].sha256,
        size_bytes: validSpec.source.files[0].size_bytes,
      };
      Object.defineProperty(throwingPathFile, "path", {
        enumerable: true,
        get() {
          throw new TypeError("path getter failed");
        },
      });

      for (const badSource of [
        revocable.proxy,
        throwingKindSource,
        { ...validSpec.source, files: [throwingPathFile] },
      ]) {
        expect(() =>
          researchGitConsent(ctx, { operation: "offer", spec: { ...validSpec, source: badSource } }),
        ).toThrow("RESEARCH_GIT_SOURCE");
      }

      // Preserve RESEARCH_GIT_SIZE when total bytes exceed MAX_BYTES
      expect(() =>
        researchGitConsent(ctx, {
          operation: "offer",
          spec: {
            ...validSpec,
            source: {
              ...validSpec.source,
              files: [{ path: "big.txt", sha256: sha256Hex("big"), size_bytes: 5 * 1024 * 1024 + 1 }],
            },
          },
        }),
      ).toThrow("RESEARCH_GIT_SIZE");
    } finally {
      db.close();
    }
  });

  it("does not leak hostile thrown values (revoked Proxy or throwing message getter) from cmd, spec, or source getters", () => {
    const { db, ctx, validSpec } = makeContext();
    try {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      const throwingMessageError = Object.defineProperty({}, "message", {
        enumerable: true,
        get() {
          throw new RangeError("message getter failed");
        },
      });

      for (const hostile of [revocable.proxy, throwingMessageError, new Error("RESEARCH_GIT_SIZE")]) {
        const hostileCmd = Object.defineProperty({ spec: validSpec }, "operation", {
          enumerable: true,
          get() {
            throw hostile;
          },
        });
        expect(() => researchGitConsent(ctx, hostileCmd)).toThrow("RESEARCH_GIT_COMMAND");

        const hostileSpec = Object.defineProperty({ ...validSpec }, "version", {
          enumerable: true,
          get() {
            throw hostile;
          },
        });
        expect(() => researchGitConsent(ctx, { operation: "offer", spec: hostileSpec })).toThrow(
          "RESEARCH_GIT_SELECTION",
        );

        const hostileSource = Object.defineProperty({ ...validSpec.source }, "kind", {
          enumerable: true,
          get() {
            throw hostile;
          },
        });
        expect(() =>
          researchGitConsent(ctx, { operation: "offer", spec: { ...validSpec, source: hostileSource } }),
        ).toThrow("RESEARCH_GIT_SOURCE");
      }
    } finally {
      db.close();
    }
  });

  it("snapshots spec once so second-read throwing or mutating getters cannot bypass validation or spoof ref", () => {
    const { db, ctx, validSpec } = makeContext();
    try {
      const expectedRef = sha256Hex(wire.canonicalJson([validSpec, ctx.root.acceptance_sha256]));

      let versionReads = 0;
      let expiryReads = 0;
      let sourceReads = 0;
      const singleReadSpec: Record<string, unknown> = {
        exchange_id: validSpec.exchange_id,
        assignment: validSpec.assignment,
        author: validSpec.author,
        recipient: validSpec.recipient,
        candidate_sha256: validSpec.candidate_sha256,
      };
      Object.defineProperty(singleReadSpec, "version", {
        enumerable: true,
        get() {
          versionReads++;
          if (versionReads > 1) throw new Error("version read twice");
          return validSpec.version;
        },
      });
      Object.defineProperty(singleReadSpec, "expires_at_ms", {
        enumerable: true,
        get() {
          expiryReads++;
          return expiryReads === 1 ? validSpec.expires_at_ms : 999_999_999;
        },
      });
      Object.defineProperty(singleReadSpec, "source", {
        enumerable: true,
        get() {
          sourceReads++;
          if (sourceReads > 1) throw new Error("source read twice");
          return validSpec.source;
        },
      });

      const res = researchGitConsent(ctx, { operation: "offer", spec: singleReadSpec });
      expect(res.state).toBe("pending");
      expect(res.ref).toBe(expectedRef);
      expect(versionReads).toBe(1);
      expect(expiryReads).toBe(1);
      expect(sourceReads).toBe(1);
    } finally {
      db.close();
    }
  });
});

describe("researchGitConsent revoke before any offer/accept", () => {
  it("commits a tombstone so a later offer/accept cannot revive the selection", () => {
    const { db, ctx, validSpec } = makeContext();
    try {
      // Neither side has offered/accepted yet: the denial must still be
      // committed (the cross-workspace caller bypasses the active/side
      // checks for revoke and retries the same cleanup on repeat).
      const revoked = researchGitConsent(ctx, { operation: "revoke", spec: validSpec });
      expect(revoked.state).toBe("revoked");
      expect(revoked.recipient).toEqual(validSpec.recipient);
      expect(revoked.expires_at_ms).toBe(validSpec.expires_at_ms);

      // Repeating the revoke is idempotent and returns the same ref.
      const again = researchGitConsent(ctx, { operation: "revoke", spec: validSpec });
      expect(again).toEqual(revoked);

      // The tombstone blocks a later offer (author) and accept (recipient).
      expect(() =>
        researchGitConsent(ctx, { operation: "offer", spec: validSpec }),
      ).toThrow("RESEARCH_GIT_REVOKED");
      const recipientCtx = {
        ...ctx,
        principal: { owner_id: "owner-b", project_id: "proj-b" },
      };
      expect(() =>
        researchGitConsent(recipientCtx, { operation: "accept", spec: validSpec }),
      ).toThrow("RESEARCH_GIT_REVOKED");
    } finally {
      db.close();
    }
  });

  it("still rejects a revoke naming a different selection than the tombstone", () => {
    const { db, ctx, validSpec } = makeContext();
    try {
      researchGitConsent(ctx, { operation: "revoke", spec: validSpec });
      const otherSpec = { ...validSpec, candidate_sha256: sha256Hex("cand-2") };
      expect(() =>
        researchGitConsent(ctx, { operation: "revoke", spec: otherSpec }),
      ).toThrow("RESEARCH_GIT_SELECTION");
    } finally {
      db.close();
    }
  });
});
