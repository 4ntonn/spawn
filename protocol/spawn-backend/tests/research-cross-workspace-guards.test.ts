import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs module without a .d.mts declaration
import { crossWorkspaceResearchExchange } from "../src/core/research-cross-workspace.mjs";

const H = (s: string) =>
  `sha256:${createHash("sha256").update(s).digest("hex")}`;

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "research-cross-guards-"));
  const db = new DatabaseSync(join(dir, "auth.sqlite"));
  const sql = {
    exec: (q: string, ...p: unknown[]) =>
      db.prepare(q).all(...(p as never[])),
  };
  let clock: unknown = 1000;
  let observeCalls = 0;
  const principalA = {
    owner_id: "owner-a",
    project_id: "project-a",
    wallet_public_key: "fixture-owner-a",
  };
  const principalB = {
    owner_id: "owner-b",
    project_id: "project-b",
    wallet_public_key: "fixture-owner-b",
  };
  const bindingA = {
    session_ref: "session-a-1",
    session_epoch: 1,
    scope: { owner_id: "owner-a", project_id: "project-a" },
    expires_at_ms: 100000,
  };
  const bindingB = {
    session_ref: "session-b-1",
    session_epoch: 1,
    scope: { owner_id: "owner-b", project_id: "project-b" },
    expires_at_ms: 100000,
  };
  const sessions = new Map([
    [bindingA.session_ref, { principal: principalA, binding: bindingA }],
    [bindingB.session_ref, { principal: principalB, binding: bindingB }],
  ]);
  const auth = {
    withCurrentManagedSession(_s: unknown, b: { session_ref: string }, fn: (x: unknown) => unknown) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn(sessions.get(b.session_ref));
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    withCurrentManagedSessions(_s: unknown, bs: { session_ref: string }[], fn: (xs: unknown[]) => unknown) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const res = fn(bs.map((b) => sessions.get(b.session_ref)));
        db.exec("COMMIT");
        return res;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  const rooms = new Map([
    [
      "owner-a/project-a/main",
      { owner_id: "owner-a", project_id: "project-a", room_id: "main", revision: 1, visibility: "public", kind: "research" },
    ],
    [
      "owner-b/project-b/contributor",
      { owner_id: "owner-b", project_id: "project-b", room_id: "contributor", revision: 1, visibility: "public", kind: "research" },
    ],
  ]);
  const observeRoom = async (_current: unknown, expected: { owner_id: string; project_id: string; room_id: string }) => {
    observeCalls++;
    return structuredClone(rooms.get(`${expected.owner_id}/${expected.project_id}/${expected.room_id}`));
  };
  const spec = {
    version: "spawn.research.cross-workspace.v1",
    assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
    coordinator: { owner_id: "owner-a", project_id: "project-a", room_id: "main", revision: 1 },
    participant: { owner_id: "owner-b", project_id: "project-b", room_id: "contributor", revision: 1 },
    thread_ref: "thread",
    expires_at_ms: 5000,
  };
  const call = (binding: unknown, command: unknown) =>
    crossWorkspaceResearchExchange(
      {
        sql,
        auth,
        hash: H,
        noSecrets: () => true,
        observeRoom,
        now: () => clock as number,
      },
      binding,
      command,
    );
  const cleanup = () => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    db,
    spec,
    bindingA,
    bindingB,
    call,
    observeCalls: () => observeCalls,
    setClock: (v: unknown) => {
      clock = v;
    },
    cleanup,
  };
}

describe("crossWorkspaceResearchExchange clock and corrupt-row guards", () => {
  it("fails closed when now() returns a negative, non-finite, or non-integer clock in status", async () => {
    const f = makeFixture();
    try {
      const joined = await f.call(f.bindingA, { operation: "join", spec: f.spec });
      await f.call(f.bindingB, { operation: "join", spec: f.spec });
      const receipt = await f.call(f.bindingA, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "orig-1",
        message_id: "msg-1",
        sequence: 1,
        reply_to: null,
        payload: { kind: "request", question_sha256: H("question") },
      });

      for (const badClock of [-1, Number.NaN, Number.POSITIVE_INFINITY, "0", 1.5]) {
        f.setClock(badClock);
        await expect(
          f.call(f.bindingA, {
            operation: "status",
            exchange_id: joined.exchange_id,
            delivery_id: receipt.delivery_id,
          }),
        ).rejects.toThrow("RESEARCH_CROSS_OBSERVATION_EXPIRED");
      }
    } finally {
      f.cleanup();
    }
  });

  it("rejects join before calling observeRoom when now() returns a negative or string clock", async () => {
    const f = makeFixture();
    try {
      for (const badClock of [-1, "0"]) {
        f.setClock(badClock);
        await expect(
          f.call(f.bindingA, { operation: "join", spec: f.spec }),
        ).rejects.toThrow("RESEARCH_CROSS_OBSERVATION_EXPIRED");
      }
      expect(f.observeCalls()).toBe(0);
    } finally {
      f.cleanup();
    }
  });

  it("fails closed with RESEARCH_CROSS_CORRUPT on malformed JSON or non-object rows in load and messageBy", async () => {
    const f = makeFixture();
    try {
      const joined = await f.call(f.bindingA, { operation: "join", spec: f.spec });
      await f.call(f.bindingB, { operation: "join", spec: f.spec });
      const receipt = await f.call(f.bindingA, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "orig-1",
        message_id: "msg-1",
        sequence: 1,
        reply_to: null,
        payload: { kind: "request", question_sha256: H("question") },
      });

      f.db
        .prepare("UPDATE research_cross_messages_v1 SET body = ? WHERE exchange_id = ?")
        .run("{corrupt", joined.exchange_id);
      await expect(
        f.call(f.bindingA, {
          operation: "status",
          exchange_id: joined.exchange_id,
          delivery_id: receipt.delivery_id,
        }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");

      f.db
        .prepare("UPDATE research_cross_exchanges_v1 SET body = ? WHERE id = ?")
        .run("null", joined.exchange_id);
      await expect(
        f.call(f.bindingA, {
          operation: "revoke",
          exchange_id: joined.exchange_id,
        }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      f.cleanup();
    }
  });
});
