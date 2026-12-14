import { afterEach, expect, it } from "vitest";
import { hash, rows } from "../src/common";
import { TestSql } from "./sql";
import {
  OutsourceJournal,
  assertOutsourceNativeAdmission,
  type OutsourceActor,
  type OutsourceJournalHost,
} from "../src/core/owner-approved-outsource-journal";
import { current, request } from "./owner-approved-outsource-fixture";

const stores: TestSql[] = [];
afterEach(() => {
  for (const sql of stores.splice(0)) sql.db.close();
});
const { owner_id, project_id, room_id } = current.source;
const owner: OutsourceActor = { owner_id, project_id, room_id, grant: null };
const agent: OutsourceActor = {
  ...owner,
  grant: {
    installation_id: "agent_a",
    bot_id: "bot",
    grant_epoch: 1,
    grant_hash: hash("active"),
    room_policy_revision: 2,
    expires_at_ms: 5000,
  },
};
const propose = { action: "propose" as const, room_id, request };
const setup = () => {
  const sql = new TestSql();
  stores.push(sql);
  let actor = agent,
    now = 1000,
    calls = 0,
    reads = 0,
    rollback = false;
  let outcome: ReturnType<OutsourceJournalHost["outcome"]> = null;
  const authority = structuredClone(current);
  const host: OutsourceJournalHost = {
    sql,
    now: () => now,
    authorized: (fn) =>
      sql.transaction(() => {
        const result = fn(actor);
        if (
          rollback &&
          rows(
            sql,
            "SELECT 1 FROM sqlite_master WHERE name='owner_outsource_v1'",
          ).length
        )
          throw Error("rolled back");
        return result;
      }),
    prepare: async () => {
      reads++;
      return () => ({ ...authority, now_ms: now });
    },
    accept: async (binding, assertCurrent) => {
      sql.transaction(assertCurrent);
      calls++;
      expect(binding.commission_id).toBe(request.commission_id);
      outcome = "accepted";
    },
    outcome: () => outcome,
  };
  return {
    sql,
    host,
    authority,
    open: () => new OutsourceJournal(host),
    who: (next: OutsourceActor) => {
      actor = next;
    },
    tick: (to: number) => {
      now = to;
    },
    rollback: () => {
      rollback = true;
    },
    counts: () => [calls, reads],
  };
};
async function queued() {
  const f = setup();
  const receipt = await f.open().run(propose);
  const ref = { room_id, proposal_id: receipt.proposal_id };
  const status = { ...ref, action: "status" };
  const decision = {
    ...ref,
    request_hash: receipt.request_hash,
    expected_revision: receipt.revision,
    idempotency_key: "decide_1",
  };
  const cancel = { ...decision, action: "cancel" };
  const approve = {
    ...decision,
    action: "approve",
    quote_hash: request.quote_hash,
    max_budget_micro_usd: "50",
    expires_at_ms: 2900,
  };
  return { ...f, status, cancel, approve, receipt };
}
it("persists exact request keys, returns only bounded projections, and never issues from reads", async () => {
  const f = await queued();
  expect(await f.open().run(propose)).toEqual(f.receipt);
  expect(await f.open().run(f.status)).toEqual(f.receipt);
  expect(f.receipt).not.toHaveProperty("quote");
  expect(f.receipt).not.toHaveProperty("owner_id");
  expect(() => f.open().review(f.receipt.proposal_id)).toThrow(
    "OWNER_REQUIRED",
  );
  await expect(
    f
      .open()
      .run({ ...propose, request: { ...request, brief_hash: hash("edited") } }),
  ).rejects.toThrow("IDEMPOTENCY_CONFLICT");
  await expect(f.open().run(f.approve)).rejects.toThrow(
    "INVALID_OUTSOURCE_COMMAND",
  );
  f.who(owner);
  expect(f.open().review(f.receipt.proposal_id).quote.quote_hash).toBe(
    request.quote_hash,
  );
  expect(f.counts()).toEqual([0, 1]);
});
it("fails closed on another grant or project, even for known receipt identifiers", async () => {
  const f = await queued();
  for (const actor of [
    { ...agent, grant: { ...agent.grant!, grant_epoch: 2 } },
    { ...owner, project_id: "other" },
  ]) {
    f.who(actor);
    await expect(f.open().run(f.status)).rejects.toThrow("NOT_FOUND");
    await expect(f.open().run(f.cancel)).rejects.toThrow("NOT_FOUND");
  }
});
it("makes cancellation durable without altering or spending the underlying quote", async () => {
  const f = await queued();
  const cancelled = await f.open().run(f.cancel);
  expect(cancelled).toMatchObject({ status: "cancelled", revision: 2 });
  expect(await f.open().run(f.cancel)).toEqual(cancelled);
  await expect(
    f
      .open()
      .run({ ...propose, request: { ...request, idempotency_key: "new_key" } }),
  ).rejects.toThrow("QUOTE_BOUND");
  f.who(owner);
  await expect(f.open().run(f.approve)).rejects.toThrow("ALREADY_DECIDED");
  expect(f.counts()[0]).toBe(0);
});
it("checks authority again after async preparation and recovers from rollback", async () => {
  const f = setup();
  f.rollback();
  await expect(f.open().run(propose)).rejects.toThrow("rolled back");
  expect(
    rows(f.sql, "SELECT 1 FROM sqlite_master WHERE name='owner_outsource_v1'"),
  ).toHaveLength(0);
  const g = await queued();
  g.who(owner);
  g.authority.source.lease_generation++;
  await expect(g.open().run(g.approve)).rejects.toThrow("STALE_PROPOSAL");
  expect(g.counts()[0]).toBe(0);
});
it("does not replay a native command after a lost response or actor restart", async () => {
  const f = await queued();
  f.who(owner);
  let sent = 0;
  f.host.accept = async () => {
    sent++;
    throw Error("no reply");
  };
  await expect(f.open().run(f.approve)).rejects.toThrow("no reply");
  expect(await f.open().run(f.approve)).toMatchObject({ status: "issued" });
  expect(await f.open().run(f.status)).toMatchObject({ status: "issued" });
  expect(sent).toBe(1);
});
it("commits the one-shot fence before parallel approval, never reports delivery on acceptance", async () => {
  const f = await queued();
  f.who(owner);
  await Promise.all([f.open().run(f.approve), f.open().run(f.approve)]);
  expect(await f.open().run(f.approve)).toMatchObject({ status: "accepted" });
  expect(f.counts()[0]).toBe(1);
  await expect(f.open().run(f.cancel)).rejects.toThrow("ALREADY_DECIDED");
  f.who(agent);
  expect(await f.open().run(f.status)).toMatchObject({ status: "accepted" });
});
it("returns inactive expiry without issuing or persisting a new action", async () => {
  const f = await queued();
  f.tick(4000);
  expect(await f.open().run(f.status)).toMatchObject({ status: "expired" });
  f.who(owner);
  await expect(f.open().run(f.approve)).rejects.toThrow("EXPIRED");
  expect(f.counts()[0]).toBe(0);
});
it("an unknown lookup creates no schema", async () => {
  const f = setup();
  await expect(
    f.open().run({
      action: "status",
      room_id,
      proposal_id: "outsource_" + "a".repeat(64),
    }),
  ).rejects.toThrow("NOT_FOUND");
  expect(rows(f.sql, "SELECT * FROM sqlite_master")).toHaveLength(0);
});

it("fences bound commissions at native acceptance and leaves ordinary commissions alone", async () => {
  const f = setup(),
    g = { commission_id: request.commission_id, source_room_id: room_id };
  const input = {
    expected_revision: current.quote.revision,
    quote_hash: request.quote_hash,
  };
  const check = (key: string, guard?: () => void, body = input) =>
    assertOutsourceNativeAdmission(f.sql, owner, g, key, body, guard);
  expect(() => check("ordinary")).not.toThrow();
  const pending = await f.open().run(propose);
  expect(() => check("ordinary")).toThrow();
  expect(() => check("ordinary", () => {})).toThrow();
  f.who(owner);
  let guarded = 0;
  f.host.accept = async (binding, assertCurrent) => {
    f.sql.transaction(() => {
      expect(() => check(binding.key)).toThrow();
      expect(() => check("other", assertCurrent)).toThrow();
      expect(() =>
        check(binding.key, assertCurrent, {
          ...input,
          quote_hash: hash("other"),
        }),
      ).toThrow();
      const publicity = { ...input, public_updates: "milestones_budget_v2" };
      expect(() => check(binding.key, assertCurrent, publicity)).toThrow();
      check(binding.key, () => {
        assertCurrent();
        guarded++;
      });
    });
  };
  const { approve } = await queued();
  expect(approve.proposal_id).toBe(pending.proposal_id);
  await f.open().run(approve);
  expect(guarded).toBe(1);
});
it("does not treat cancellation as generic authority to accept the bound quote", async () => {
  const f = await queued();
  await f.open().run(f.cancel);
  expect(() =>
    assertOutsourceNativeAdmission(
      f.sql,
      owner,
      { commission_id: request.commission_id, source_room_id: room_id },
      "ordinary",
      { expected_revision: 1, quote_hash: request.quote_hash },
    ),
  ).toThrow();
});

it("confirms the exact persisted decision instead of relying on a connection's previous write count", async () => {
  const f = await queued(),
    statements: string[] = [];
  const exec = f.sql.exec.bind(f.sql);
  f.sql.exec = <T>(statement: string, ...params: unknown[]) => {
    statements.push(statement);
    return exec<T>(statement, ...params);
  };
  const decision = await f.open().run(f.cancel);
  expect(decision.status).toBe("cancelled");
  expect(statements.some((s) => s.includes("changes()"))).toBe(false);
  expect(
    statements.some(
      (s) =>
        s.startsWith("SELECT") && s.includes("decision_key=? AND body_hash=?"),
    ),
  ).toBe(true);
});
