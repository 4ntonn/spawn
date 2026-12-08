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

const stubAuthority = {
  sql: {
    exec() {
      throw new Error("sql should not be called for invalid command");
    },
  },
  auth: {
    withCurrentManagedSession() {
      throw new Error("auth should not be called for invalid command");
    },
    withCurrentManagedSessions() {
      throw new Error("auth should not be called for invalid command");
    },
  },
  hash: () => "sha256:" + "0".repeat(64),
  noSecrets: () => true,
  observeRoom: async () => {
    throw new Error("observeRoom should not be called for invalid command");
  },
  observeDestinationReceipt: async () => {
    throw new Error("observeDestinationReceipt should not be called for invalid command");
  },
  now: () => 1000,
};

describe("crossWorkspaceResearchExchange command canonicalization guards", () => {
  it("normalizes non-canonical, oversized, deep, throwing-getter, and revoked-proxy commands to RESEARCH_CROSS_COMMAND", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { nested: deep };

    const throwingGetter = Object.defineProperty({}, "operation", {
      enumerable: true,
      get() {
        throw new TypeError("getter failed");
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    const invalidCommands: unknown[] = [
      undefined,
      null,
      [],
      "join",
      42,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1n,
      Symbol("cmd"),
      () => {},
      new Date(),
      new Map(),
      { operation: "\ud800" },
      { operation: "join", extra: Number.NaN },
      { operation: "join", extra: undefined },
      { operation: "join", payload: "x".repeat(70_000) },
      circular,
      deep,
      throwingGetter,
      revocable.proxy,
    ];

    for (const raw of invalidCommands) {
      await expect(
        crossWorkspaceResearchExchange(stubAuthority, {}, raw),
      ).rejects.toThrow("RESEARCH_CROSS_COMMAND");
    }
  });

  it("normalizes parseable-but-non-canonical stored rows in load(), messageBy(), and accepted()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "research-cross-stored-"));
    const db = new DatabaseSync(join(dir, "auth.sqlite"));
    const sql = {
      exec: (q: string, ...p: unknown[]) =>
        db.prepare(q).all(...(p as never[])),
    };
    const principalA = { owner_id: "owner-a", project_id: "project-a", wallet_public_key: "fixture-owner-a" };
    const principalB = { owner_id: "owner-b", project_id: "project-b", wallet_public_key: "fixture-owner-b" };
    const bindingA = { session_ref: "session-a-1", session_epoch: 1, scope: { owner_id: "owner-a", project_id: "project-a" }, expires_at_ms: 100000 };
    const bindingB = { session_ref: "session-b-1", session_epoch: 1, scope: { owner_id: "owner-b", project_id: "project-b" }, expires_at_ms: 100000 };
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
      ["owner-a/project-a/main", { owner_id: "owner-a", project_id: "project-a", room_id: "main", revision: 1, visibility: "public", kind: "research" }],
      ["owner-b/project-b/contributor", { owner_id: "owner-b", project_id: "project-b", room_id: "contributor", revision: 1, visibility: "public", kind: "research" }],
    ]);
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
          observeRoom: async (_c: unknown, expected: { owner_id: string; project_id: string; room_id: string }) =>
            structuredClone(rooms.get(`${expected.owner_id}/${expected.project_id}/${expected.room_id}`)),
          now: () => 1000,
        },
        binding,
        command,
      );

    try {
      const joined = await call(bindingA, { operation: "join", spec });
      await call(bindingB, { operation: "join", spec });
      const reqReceipt = await call(bindingA, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "orig-1",
        message_id: "msg-1",
        sequence: 1,
        reply_to: null,
        payload: { kind: "request", question_sha256: H("question") },
      });
      await call(bindingB, {
        operation: "send",
        exchange_id: joined.exchange_id,
        original_key: "orig-2",
        message_id: "msg-2",
        sequence: 2,
        reply_to: "msg-1",
        payload: { kind: "accept", reason: "ok" },
      });

      // 1. accepted(): non-canonical accept outbox packet (expires_at_ms: 1e999 -> Infinity) -> RESEARCH_CROSS_ASSIGNMENT_DENIED
      const ns = JSON.stringify([`exchange-${joined.exchange_id.slice(7)}-coordinator`, "coordinator"]);
      const origAccept = db
        .prepare("SELECT seq, packet FROM research_outbox_v1 WHERE ns=? AND thread=? AND seq=2")
        .get(ns, "thread") as { seq: number; packet: string };
      const corruptAcceptPacket = origAccept.packet.replace(/"expires_at_ms":\d+/, '"expires_at_ms":1e999');
      db.prepare("UPDATE research_outbox_v1 SET packet=? WHERE ns=? AND thread=? AND seq=2").run(
        corruptAcceptPacket,
        ns,
        "thread",
      );
      await expect(
        call(bindingA, {
          operation: "git_consent",
          exchange_id: joined.exchange_id,
          command: { operation: "read", spec: { exchange_id: joined.exchange_id } },
        }),
      ).rejects.toThrow("RESEARCH_CROSS_ASSIGNMENT_DENIED");

      // 2. messageBy(): non-canonical envelope (1e999) and missing envelope -> RESEARCH_CROSS_CORRUPT
      db.prepare("UPDATE research_cross_messages_v1 SET body=? WHERE exchange_id=?").run(
        `{"exchange_id":${JSON.stringify(joined.exchange_id)},"envelope":{"expires_at_ms":1e999},"envelope_sha256":"${H("x")}"}`,
        joined.exchange_id,
      );
      await expect(
        call(bindingA, { operation: "status", exchange_id: joined.exchange_id, delivery_id: reqReceipt.delivery_id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");

      db.prepare("UPDATE research_cross_messages_v1 SET body=? WHERE exchange_id=?").run(
        JSON.stringify({ exchange_id: joined.exchange_id, envelope_sha256: H("x") }),
        joined.exchange_id,
      );
      await expect(
        call(bindingA, { operation: "status", exchange_id: joined.exchange_id, delivery_id: reqReceipt.delivery_id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");

      // 3. load(): non-canonical spec (1e999) and missing spec -> RESEARCH_CROSS_CORRUPT
      db.prepare("UPDATE research_cross_exchanges_v1 SET body=? WHERE id=?").run(
        `{"id":${JSON.stringify(joined.exchange_id)},"spec":{"expires_at_ms":1e999}}`,
        joined.exchange_id,
      );
      await expect(
        call(bindingA, { operation: "status", exchange_id: joined.exchange_id, delivery_id: reqReceipt.delivery_id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");

      db.prepare("UPDATE research_cross_exchanges_v1 SET body=? WHERE id=?").run(
        JSON.stringify({ id: joined.exchange_id }),
        joined.exchange_id,
      );
      await expect(
        call(bindingA, { operation: "status", exchange_id: joined.exchange_id, delivery_id: reqReceipt.delivery_id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
