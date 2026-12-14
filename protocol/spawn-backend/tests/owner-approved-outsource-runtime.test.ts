import { afterEach, expect, it } from "vitest";
import { TestSql } from "./sql";
import { current } from "./owner-approved-outsource-fixture";
import {
  bindOutsourceRuntime,
  requireOutsourcePolicy,
} from "../src/core/owner-approved-outsource-runtime";

const stores: TestSql[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});
const { owner_id, project_id, room_id } = current.source;
const actor = { owner_id, project_id, room_id, grant: null };
const session = { id: "owner" };
const policy = {
  NATIVE_WORK_DECISION_ENABLED: "true",
  PLATFORM_HIRING_ENABLED: "true",
  NATIVE_COLLABORATION_PROPOSALS_ENABLED: "true",
  delegationOverride: null,
};
function fixture() {
  const sql = new TestSql();
  stores.push(sql);
  const principal = { owner_id, project_id };
  sql.exec(
    "CREATE TABLE workspace_identity(id INTEGER PRIMARY KEY,body TEXT NOT NULL)",
  );
  sql.exec(
    "INSERT INTO workspace_identity VALUES(1,?)",
    JSON.stringify(principal),
  );
  sql.exec(
    "CREATE TABLE room_workspaces(room_id TEXT PRIMARY KEY,owner TEXT,project TEXT,body TEXT)",
  );
  const write = (extra = {}) =>
    sql.exec(
      "INSERT OR REPLACE INTO room_workspaces VALUES(?,?,?,?)",
      room_id,
      owner_id,
      project_id,
      JSON.stringify({
        room_id,
        project_id,
        revision: 2,
        kind: "research",
        ...extra,
      }),
    );
  write();
  let selected = 0,
    checked = 0,
    consent = 0,
    transactions = 0;
  const runtime = {
    sql,
    workspace: {
      principal,
      readWithSession: <T>(binding: unknown, fn: () => T) => {
        expect(binding).toEqual(session);
        consent++;
        return sql.transaction(fn);
      },
      coordinatorRun: (id: string) =>
        id === "plan" ? { room_id, room_revision: 2, effect_id: "call" } : null,
      coordinatorModelResult: (id: string, effect: string) => ({ id, effect }),
    },
    rooms: {
      assertPrivateExternalOperation: () => {
        checked++;
      },
      get: () => ({ room_id, project_id, revision: 2, kind: "research" }),
    },
    atomic: <T>(fn: () => T) => {
      transactions++;
      return sql.transaction(fn);
    },
    selected: () => {
      selected++;
    },
    lease: () => 3,
    policy: () => requireOutsourcePolicy(policy, true, "injected_test"),
    admit: async () => {},
    receiver: async () => ({
      receiver: current.receiver,
      routes: current.routes,
      executor_pin_hash: current.quote.executor_pin_hash,
    }),
    accept: async () => {
      throw Error("no acceptance in read test");
    },
  };
  return {
    runtime,
    write,
    counts: () => [consent, transactions, selected, checked],
  };
}
it("requires all existing policy gates, never substituting a dev mode or a canary", () => {
  expect(() =>
    requireOutsourcePolicy(policy, true, "injected_test"),
  ).not.toThrow();
  expect(() => requireOutsourcePolicy(policy, true, null)).toThrow();
  expect(() =>
    requireOutsourcePolicy(policy, false, "injected_test"),
  ).toThrow();
  expect(() =>
    requireOutsourcePolicy(
      { ...policy, delegationOverride: "{}" },
      true,
      "injected_test",
    ),
  ).toThrow();
  for (const key of Object.keys(policy))
    expect(() =>
      requireOutsourcePolicy(
        { ...policy, [key]: "false" },
        true,
        "injected_test",
      ),
    ).toThrow();
});
it("requires an explicit absent-override projection and rejects an omitted host field", () => {
  const { delegationOverride: _override, ...unprojected } = policy;
  expect(() => {
    // @ts-expect-error An unprojected host environment is not an accepted policy.
    requireOutsourcePolicy(unprojected, true, "injected_test");
  }).toThrow("OUTSOURCE_HANDOFF_UNAVAILABLE");
  expect(() => requireOutsourcePolicy(
    { ...policy, delegationOverride: "" }, true, "injected_test",
  )).toThrow("OUTSOURCE_HANDOFF_UNAVAILABLE");
});
it("binds canonical room and planning capture inside session fencing, not caller room metadata", () => {
  const f = fixture();
  const host = bindOutsourceRuntime(f.runtime, actor, session);
  host.transaction(() => {
    host.owns();
    expect(host.room()).toEqual({
      kind: "research",
      revision: 2,
      lease_generation: 3,
    });
    expect(host.capture("plan")).toEqual({ id: "plan", effect: "call" });
    expect(host.capture("missing")).toBeNull();
  });
  expect(f.counts()).toEqual([1, 0, 0, 1]);
  f.write({ owner_id: "different" });
  expect(() => host.transaction(() => host.owns())).toThrow();
  f.write({ revision: 3 });
  expect(() => host.transaction(() => host.room())).toThrow();
});
it("checks delegated egress on reads and never installs the owner accept port for the agent", () => {
  const f = fixture();
  const viaAgent = {
    ...actor,
    grant: {
      installation_id: "inst",
      bot_id: "bot",
      grant_hash: "hash",
      grant_epoch: 1,
      room_policy_revision: null,
      expires_at_ms: 9000,
    },
  };
  const host = bindOutsourceRuntime(f.runtime, viaAgent, undefined);
  expect(host.accept).toBeUndefined();
  host.transaction(() => host.owns());
  expect(f.counts()).toEqual([0, 1, 1, 0]);
  expect(() => bindOutsourceRuntime(f.runtime, viaAgent, session)).toThrow();
  expect(() => bindOutsourceRuntime(f.runtime, actor, undefined)).toThrow();
  f.runtime.sql.exec(
    "UPDATE workspace_identity SET body=?",
    JSON.stringify({ owner_id, project_id: "other" }),
  );
  expect(() => host.transaction(() => host.owns())).toThrow();
});
