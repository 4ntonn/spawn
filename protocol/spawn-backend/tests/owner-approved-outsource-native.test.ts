import {
  bindOutsourceRuntime,
  requireOutsourcePolicy,
} from "../src/core/owner-approved-outsource-runtime";
import type { OutsourceActor } from "../src/core/owner-approved-outsource-journal";
import { buildOutsourceReceiver } from "../src/core/owner-approved-outsource-receiver";
import {
  runOutsourceAgentHttp,
  runOutsourceOwnerHttp,
  runOutsourceReceiverHttp,
} from "../src/core/owner-approved-outsource-http";
import { outsourceStatus } from "../src/core/owner-approved-outsource-contracts";

import { afterEach, expect, it } from "vitest";
import {
  runOutsourceWorkspace,
  type OutsourceWorkspace,
} from "../src/core/owner-approved-outsource-workspace";
import { assertOutsourceNativeAdmission } from "../src/core/owner-approved-outsource-journal";
import { hash } from "../src/common";
import { TestSql } from "./sql";
import { current, request } from "./owner-approved-outsource-fixture";
import { createOutsourceProposal } from "../src/core/owner-approved-outsource";
import {
  readOutsourceOriginals,
  nativeOutsourceOutcome,
} from "../src/core/owner-approved-outsource-native";

const stores: TestSql[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.db.close();
});
function fixture() {
  const sql = new TestSql();
  stores.push(sql);
  const { owner_id, project_id, room_id } = current.source;
  const principal = { owner_id, project_id, wallet_public_key: "test-wallet" },
    session = {
      session_ref: "owner_session",
      session_epoch: 1,
      scope: { owner_id, project_id },
      expires_at_ms: 5000,
    };
  const capture = { step: "planning", effect_id: "effect_1" };
  const goal = {
    goal_id: request.origin_goal_id,
    room_id,
    room_revision: 2,
    quote_hash: hash("original"),
    phase: "revision_required",
    approval_hash: hash("original consent"),
    quote: {
      room_revision: 2,
      work_decision_contract: {
        version: "native_capability_guard_v1",
        output_contract: { room_kind: "research" },
      },
    },
    work_decision: {
      version: "spawn.native-work-decision.v1",
      original_quote_hash: hash("original"),
      status: "approval_required",
      execution_authority: "none",
      next_action: "review_new_quote",
      planning_capture_hash: hash(capture),
      required_capabilities: ["research.cited_findings", "coding.diff_review"],
    },
    steps: [{ kind: "planning", run_id: "plan_1" }],
    budget_observation: { state: "closed", cost_held_micro_usd: "0" },
  };
  const { service_id, service_hash } = request;
  const pins = {
    service_id,
    service_hash,
    room_id: request.room_id,
    room_revision: 8,
    kind: "coding",
    agent_version: 3,
    output_kind: "text",
    model_route: { route_id: "route" },
  };
  const executor = {
    ...pins,
    pin_hash: hash({ domain: "spawn.platform-room-executor.v1", ...pins }),
  };
  const execution = {
    kind: "coordinator",
    goal_id: "fresh_goal",
    brief_hash: request.brief_hash,
    quote_hash: hash("team"),
    cost_max_micro_usd: "45",
    expires_at_ms: 4000,
  };
  const quote_hash = hash({
    schema: "spawn.platform-service-quote.v1",
    principal,
    session,
    source_room_id: room_id,
    source_room_revision: 2,
    executor_pin_hash: executor.pin_hash,
    execution,
    pricing_policy: "original_provider_cost_pass_through",
  });
  const commission = {
    principal,
    session,
    source_room_id: room_id,
    source_room_revision: 2,
    execution,
    executor,
    commission_id: request.commission_id,
    brief: "review this proposed diff",
    max_budget_micro_usd: "50",
    quote_hash,
    consent_hash: null,
    revision: 1,
    state: "quoted",
    operation: null,
    media_intent: null,
  };
  const host = {
    sql,
    principal,
    room_id,
    session,
    now: () => 1000,
    room: () => ({ kind: "research", revision: 2, lease_generation: 1 }),
    capture: (run: string) => (run === "plan_1" ? capture : null),
  };
  const input = { ...request, quote_hash };
  sql.exec(
    "CREATE TABLE core_coordinator_goals(goal_id TEXT PRIMARY KEY,owner TEXT,project TEXT,body TEXT)",
  );
  sql.exec(
    "CREATE TABLE core_platform_service_commissions(id TEXT PRIMARY KEY,owner TEXT,project TEXT,body TEXT)",
  );
  sql.exec(
    "CREATE TABLE commands(route TEXT,key TEXT,body_hash TEXT,result TEXT,PRIMARY KEY(route,key))",
  );
  const update = (fromGoal = {}, fromQuote = {}) => {
    sql.exec(
      "INSERT OR REPLACE INTO core_coordinator_goals VALUES(?,?,?,?)",
      goal.goal_id,
      owner_id,
      project_id,
      JSON.stringify({ ...goal, ...fromGoal }),
    );
    sql.exec(
      "INSERT OR REPLACE INTO core_platform_service_commissions VALUES(?,?,?,?)",
      commission.commission_id,
      owner_id,
      project_id,
      JSON.stringify({ ...commission, ...fromQuote }),
    );
  };
  update();
  const read = () => readOutsourceOriginals(host, input);
  const proposal = () =>
    createOutsourceProposal(input, { ...current, ...read().local });
  return { sql, goal, host, commission, read, update, proposal, input };
}
it("re-reads the exact coordinator capture, native quote and local capacity without materializing data", () => {
  const f = fixture(),
    before = f.sql.db.prepare("SELECT total_changes() AS n").get();
  const p = f.proposal();
  expect(p.source.missing).toEqual(["coding.diff_review"]);
  expect(p.source.decision_hash).toEqual(hash(f.goal.work_decision));
  expect(p.quote.executor_pin_hash).toEqual(f.commission.executor.pin_hash);
  expect(f.read().selection).toEqual({
    service_id: request.service_id,
    service_hash: request.service_hash,
  });
  for (const privateText of [
    "test-wallet",
    "owner_session",
    "review this proposed diff",
    "effect_1",
  ])
    expect(JSON.stringify(p)).not.toContain(privateText);
  expect(f.sql.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
});
it("requires a closed unmet decision, not an inquiry, running goal or local capability", () => {
  const f = fixture();
  for (const changes of [
    { commission: {} },
    { phase: "executing" },
    { room_revision: 4 },
    { steps: [] },
    { budget_observation: { state: "open", cost_held_micro_usd: "10" } },
    {
      work_decision: {
        ...f.goal.work_decision,
        planning_capture_hash: hash("different"),
      },
    },
    {
      work_decision: {
        ...f.goal.work_decision,
        required_capabilities: ["research.cited_findings"],
      },
    },
  ]) {
    f.update(changes);
    expect(f.proposal).toThrow();
  }
});
it("rejects changed native quotes, transitive permissions, private reference and owner-session drift", () => {
  const f = fixture();
  for (const changes of [
    { brief: "other" },
    { operation: {} },
    { executor: { ...f.commission.executor, room_revision: 9 } },
    { principal: { ...f.host.principal, project_id: "other" } },
    { session: { id: "not_current" } },
    { native_collaboration_origin: {} },
    { managed_job_funding: {} },
    { delegation: {} },
    { connect_request: {} },
    { media_intent: { media_references: {} } },
    { state: "accepted" },
    { execution: { ...f.commission.execution, cost_max_micro_usd: "49" } },
  ]) {
    f.update({}, changes);
    expect(f.proposal).toThrow();
  }
});
it("requires the exact native acceptance command plus matching receiver consent and a real delivery acknowledgement", () => {
  const f = fixture(),
    p = f.proposal(),
    read = () =>
      nativeOutsourceOutcome(f.host.sql, f.host.principal, p, "native_key");
  const accepted = {
    revision: 2,
    state: "accepted",
    consent_hash: hash("consent"),
  };
  f.update({}, accepted);
  expect(read()).toBeNull();
  const { commission_id: id, quote_hash } = f.commission;
  f.sql.exec(
    "INSERT INTO commands VALUES(?,?,?,?)",
    "POST platform-service/accept",
    "native_key",
    hash({ id, expected_revision: 1, quote_hash }),
    JSON.stringify({ commission_id: id }),
  );
  expect(read()).toBe("accepted");
  f.update({}, { ...accepted, consent_hash: null });
  expect(read()).toBeNull();
  f.update({}, { ...accepted, state: "delivered" });
  expect(read()).not.toBe("delivered");
  f.update(
    {},
    {
      ...accepted,
      state: "delivered",
      delivery_acknowledgement_hash: hash("delivery"),
    },
  );
  expect(read()).toBe("delivered");
  f.update({}, { ...accepted, quote_hash: hash("replacement") });
  expect(read()).toBeNull();
});

async function workspaceFixture() {
  const f = fixture();
  const { owner_id, project_id, room_id } = current.source;
  let calls = 0,
    lookups = 0,
    grantCurrent = true,
    executions = 0,
    lease = 1,
    moveAfterClaim = false,
    loseReply = false;
  const grant = {
    installation_id: "inst",
    bot_id: "bot",
    grant_epoch: 1,
    grant_hash: hash("install"),
    room_policy_revision: 3,
    expires_at_ms: 9000,
  };
  const owner: OutsourceWorkspace = {
    ...f.host,
    actor: { owner_id, project_id, room_id, grant: null },
    transaction: (fn) => f.sql.transaction(fn),
    owns: () => {},
    refresh: async () => {},
    admit: async () => {},
    recheckGrant: async (g) => {
      if (!grantCurrent || g.grant_hash !== grant.grant_hash)
        throw Error("grant changed");
    },
    receiver: async (query) => {
      lookups++;
      expect(Object.keys(query).sort()).toEqual(["capability", "selection"]);
      expect(query.selection.service_hash).toBe(f.input.service_hash);
      return {
        receiver: { ...current.receiver, lease_generation: lease },
        routes: current.routes,
        executor_pin_hash: f.commission.executor.pin_hash,
      };
    },
    accept: async (binding, fence) => {
      calls++;
      if (moveAfterClaim) lease++;
      await fence.refresh();
      const { commission_id: id, key, expected_revision, quote_hash } = binding;
      f.sql.transaction(() => {
        assertOutsourceNativeAdmission(
          f.sql,
          f.host.principal,
          f.commission,
          key,
          { expected_revision, quote_hash },
          fence.assertCurrent,
        );
        executions++;
        f.update(
          {},
          {
            state: "accepted",
            revision: 2,
            consent_hash: hash("native consent"),
          },
        );
        f.sql.exec(
          "INSERT INTO commands VALUES(?,?,?,?)",
          "POST platform-service/accept",
          key,
          hash({ id, expected_revision, quote_hash }),
          JSON.stringify({ commission_id: id }),
        );
      });
      if (loseReply) throw Error("reply lost");
    },
  };
  const agent: OutsourceWorkspace = {
    ...owner,
    session: undefined,
    accept: undefined,
    actor: { ...owner.actor, grant },
  };
  const run = (who: OutsourceWorkspace, cmd: unknown) =>
    runOutsourceWorkspace(who, cmd);
  const propose = { action: "propose", room_id, request: f.input };
  const p = await run(agent, propose);
  const status = { action: "status", room_id, proposal_id: p.proposal_id };
  const approval = {
    ...status,
    action: "approve",
    expected_revision: p.revision,
    request_hash: p.request_hash,
    quote_hash: f.input.quote_hash,
    max_budget_micro_usd: "50",
    expires_at_ms: 3000,
    idempotency_key: "owner_approval",
  };
  return {
    owner,
    agent,
    status,
    approval,
    propose,
    run,
    counts: () => [calls, lookups, executions],
    revoke: () => {
      grantCurrent = false;
    },
    move: () => {
      moveAfterClaim = true;
    },
    lose: () => {
      loseReply = true;
    },
  };
}
it("hands a delegated proposal to its owner and recovers the exact native acceptance after a lost reply", async () => {
  const f = await workspaceFixture();
  expect(await f.run(f.agent, f.status)).not.toHaveProperty("quote");
  expect(await f.run(f.owner, f.status)).toHaveProperty(
    "quote.cost_max_micro_usd",
    "45",
  );
  expect(f.counts()).toEqual([0, 1, 0]);
  await expect(f.run(f.agent, f.approval)).rejects.toThrow();
  f.lose();
  await expect(f.run(f.owner, f.approval)).rejects.toThrow("reply lost");
  expect((await f.run(f.owner, f.approval)).status).toBe("accepted");
  expect((await f.run(f.agent, f.status)).status).toBe("accepted");
  expect(f.counts()).toEqual([1, 3, 1]);
});
it("rechecks the original grant and the exact receiver again before the native command", async () => {
  const f = await workspaceFixture();
  f.revoke();
  await expect(f.run(f.owner, f.approval)).rejects.toThrow("grant changed");
  expect(f.counts()[0]).toBe(0);
  const g = await workspaceFixture();
  g.move();
  await expect(g.run(g.owner, g.approval)).rejects.toThrow();
  expect((await g.run(g.owner, g.approval)).status).toBe("issued");
  expect(g.counts()).toEqual([1, 3, 0]);
});
it("requires a current source room and never invokes native authority on cancellation or replay", async () => {
  const f = await workspaceFixture();
  const { max_budget_micro_usd, expires_at_ms, quote_hash, ...rest } =
    f.approval;
  const cancel = { ...rest, action: "cancel" };
  expect((await f.run(f.agent, cancel)).status).toBe("cancelled");
  expect((await f.run(f.agent, f.propose)).status).toBe("cancelled");
  f.owner.owns = () => {
    throw Error("source changed");
  };
  await expect(f.run(f.owner, f.status)).rejects.toThrow("source changed");
  expect(f.counts()).toEqual([0, 1, 0]);
});
function transportFixture() {
  const f = fixture();
  const { owner_id, project_id, room_id } = current.source;
  const session = f.host.session,
    at = () => 1000;
  const principal = {
    owner_id,
    project_id,
    room_ids: [room_id],
    bot_id: "agent_a",
    grant_id: "inst",
    installation_id: "inst",
    grant_epoch: 3,
    room_policy_revision: 5,
    expires_at_ms: 2600,
    scopes: ["rooms:read_selected", "commissions:request"],
  };
  const installation = {
    ...principal,
    expires_at_ms: 8100,
    client_id: "test",
    state: "active",
    acceptance_policy: "owner_approval",
  };
  const packet = { action: "propose", room_id, request: f.input };
  const ports = {
    now: at,
    isWorkspace: (s: { owner_id: string; project_id: string }) =>
      s.owner_id === owner_id && s.project_id === project_id,
    installation: async () => ({ ...installation }),
    authorizeOwner: async (raw: unknown) => {
      expect(raw).toEqual(session);
      return { principal: f.host.principal, session };
    },
    authorizeAgent: async () => ({
      principal: { ...principal },
      client_id: "test",
    }),
    open: async () => ({
      ...f.host,
      transaction: <T>(fn: () => T) => f.sql.transaction(fn),
      owns: () => {},
      admit: async () => {},
      receiver: async () => ({
        receiver: current.receiver,
        routes: current.routes,
        executor_pin_hash: f.commission.executor.pin_hash,
      }),
    }),
  };
  const req = (path: string, agent = false) =>
    new Request("https://internal.spawn/" + path, {
      method: "POST",
      headers: agent ? { Authorization: "Bearer synthetic" } : {},
    });
  const agent = req("external-backroom-outsource", true),
    owner = req("owner-backroom-outsource"),
    operator = req("outsource-receiver");
  return {
    f,
    ports,
    packet,
    principal,
    installation,
    session,
    req,
    agent,
    owner,
    operator,
  };
}
it("routes only the delegated command, redacts its result and lets the bound owner inspect and cancel", async () => {
  const { ports, packet, session, agent, owner } = transportFixture();
  const first = await runOutsourceAgentHttp(agent, { command: packet }, ports);
  expect(outsourceStatus.parse(first)).toEqual(first);
  const read = {
    action: "status",
    room_id: packet.room_id,
    proposal_id: first.proposal_id,
  };
  expect(await runOutsourceAgentHttp(agent, { command: read }, ports)).toEqual(
    first,
  );
  const review = await runOutsourceOwnerHttp(
    owner,
    { command: read, session },
    ports,
  );
  expect(review).toHaveProperty("quote.cost_max_micro_usd", "45");
  const cancel = {
    ...read,
    action: "cancel",
    expected_revision: first.revision,
    request_hash: first.request_hash,
    idempotency_key: "cancel_1",
  };
  expect(
    (await runOutsourceOwnerHttp(owner, { command: cancel, session }, ports))
      .status,
  ).toBe("cancelled");
  expect(
    (await runOutsourceAgentHttp(agent, { command: read }, ports)).status,
  ).toBe("cancelled");
});
it("validates internal transport and authenticates again before the proposal write", async () => {
  const { ports, packet, principal, agent, owner, f, req } = transportFixture();
  for (const r of [
    owner,
    req("external-backroom-outsource"),
    req("external-backroom-outsource?other=1", true),
  ])
    await expect(
      runOutsourceAgentHttp(r, { command: packet }, ports),
    ).rejects.toThrow();
  await expect(
    runOutsourceAgentHttp(agent, { command: packet, principal }, ports),
  ).rejects.toThrow();
  await expect(
    runOutsourceAgentHttp(
      agent,
      { command: packet },
      { ...ports, isWorkspace: () => false },
    ),
  ).rejects.toThrow();
  let reads = 0;
  await expect(
    runOutsourceAgentHttp(
      agent,
      { command: packet },
      {
        ...ports,
        authorizeAgent: async () => {
          if (++reads === 3) principal.grant_epoch++;
          return ports.authorizeAgent();
        },
      },
    ),
  ).rejects.toThrow();
  // Initial resolution, preflight, failed before-write refresh and the final response fence.
  expect(reads).toBe(4);
  expect(
    f.sql.db
      .prepare("SELECT 1 FROM sqlite_master WHERE name='owner_outsource_v1'")
      .get(),
  ).toBeUndefined();
});
it("does not allow owner decisions on an agent route or accept caller-supplied receiver context", async () => {
  const { ports, packet, agent, operator } = transportFixture();
  const p = await runOutsourceAgentHttp(agent, { command: packet }, ports);
  const approval = {
    action: "approve",
    room_id: packet.room_id,
    proposal_id: p.proposal_id,
    expected_revision: 1,
    request_hash: p.request_hash,
    quote_hash: packet.request.quote_hash,
    max_budget_micro_usd: "50",
    expires_at_ms: 2000,
    idempotency_key: "approve_1",
  };
  await expect(
    runOutsourceAgentHttp(agent, { command: approval }, ports),
  ).rejects.toThrow();
  const query = {
    selection: {
      service_id: request.service_id,
      service_hash: request.service_hash,
    },
    capability: request.capability,
  };
  let count = 0;
  const project = async () => {
    count++;
    return {
      receiver: current.receiver,
      routes: current.routes,
      executor_pin_hash: current.quote.executor_pin_hash,
    };
  };
  await expect(
    runOutsourceReceiverHttp(
      operator,
      { ...query, room_id: packet.room_id },
      project,
    ),
  ).rejects.toThrow();
  await expect(
    runOutsourceReceiverHttp(agent, query, project),
  ).rejects.toThrow();
  expect(
    (await runOutsourceReceiverHttp(operator, query, project)).receiver,
  ).toEqual(current.receiver);
  expect(count).toBe(1);
});

it("checks the exact owner binding again rather than trusting an old session or permitting a second decision", async () => {
  const { agent, owner, ports, packet, session } = transportFixture();
  const first = await runOutsourceAgentHttp(agent, { command: packet }, ports);
  const cancel = {
    action: "cancel",
    room_id: packet.room_id,
    proposal_id: first.proposal_id,
    expected_revision: first.revision,
    request_hash: first.request_hash,
    idempotency_key: "owner_cancel",
  };
  let n = 0;
  await expect(
    runOutsourceOwnerHttp(
      owner,
      { command: cancel, session },
      {
        ...ports,
        authorizeOwner: async (raw) => {
          const held = await ports.authorizeOwner(raw);
          if (++n > 1)
            return {
              ...held,
              session: { ...session, session_ref: "new_session" },
            };
          return held;
        },
      },
    ),
  ).rejects.toThrow();
  expect(
    (await runOutsourceAgentHttp(agent, { command: packet }, ports)).status,
  ).toBe("approval_required");
});

it("checks the packet binding against the authenticated owner's scoped session before the first read", async () => {
  const { ports, agent, owner, packet, session } = transportFixture();
  const first = await runOutsourceAgentHttp(agent, { command: packet }, ports);
  const command = {
    action: "status",
    room_id: packet.room_id,
    proposal_id: first.proposal_id,
  };
  const principal = {
    owner_id: session.scope.owner_id,
    project_id: session.scope.project_id,
  };
  let opened = 0;
  const server = {
    ...ports,
    authorizeOwner: async () => ({ principal, session }),
    open: async () => {
      opened++;
      return ports.open();
    },
  };
  await expect(
    runOutsourceOwnerHttp(
      owner,
      { command, session: { ...session, session_epoch: 2 } },
      server,
    ),
  ).rejects.toThrow();
  await expect(
    runOutsourceOwnerHttp(
      owner,
      { command, session },
      { ...server, now: () => session.expires_at_ms },
    ),
  ).rejects.toThrow();
  expect(opened).toBe(0);
});

it("composes delegated HTTP, operator policy, SQL, owner consent and a one-shot unresolved native boundary", async () => {
  const { f, ports, packet, agent, owner, operator, session } =
    transportFixture();
  const { sql, host, commission } = f,
    { owner_id, project_id, room_id } = current.source;
  let nominated = 0,
    attempts = 0,
    admissions = 0,
    selected = 0;
  const config = {
    NATIVE_WORK_DECISION_ENABLED: "true",
    NATIVE_COLLABORATION_PROPOSALS_ENABLED: "true",
    PLATFORM_HIRING_ENABLED: "true",
    delegationOverride: null,
  };
  sql.exec(
    "CREATE TABLE workspace_identity(id INTEGER PRIMARY KEY,body TEXT NOT NULL)",
  );
  sql.exec(
    "INSERT INTO workspace_identity VALUES(1,?)",
    JSON.stringify(host.principal),
  );
  sql.exec(
    "CREATE TABLE room_workspaces(room_id TEXT PRIMARY KEY,owner TEXT,project TEXT,body TEXT)",
  );
  const room = { room_id, project_id, kind: "research", revision: 2 };
  sql.exec(
    "INSERT INTO room_workspaces VALUES(?,?,?,?)",
    room_id,
    owner_id,
    project_id,
    JSON.stringify(room),
  );
  const runtime = {
    ...ports,
    open: async (actor: OutsourceActor, binding: typeof session | undefined) =>
      bindOutsourceRuntime(
        {
          sql,
          workspace: {
            principal: host.principal,
            readWithSession: <T>(b: unknown, run: () => T) => {
              expect(b).toEqual(session);
              return sql.transaction(run);
            },
            coordinatorRun: (run) =>
              run === "plan_1"
                ? {
                    room_id,
                    room_revision: room.revision,
                    effect_id: "effect_1",
                  }
                : null,
            coordinatorModelResult: (run, effect) => {
              expect(effect).toBe("effect_1");
              return host.capture(run);
            },
          },
          rooms: {
            get: () => room,
            assertPrivateExternalOperation: (id) => expect(id).toEqual(room_id),
          },
          policy: () => requireOutsourcePolicy(config, true, "injected_test"),
          atomic: (fn) => sql.transaction(fn),
          lease: () => 1,
          selected: (id) => {
            expect(id).toBe(room_id);
            selected++;
          },
          admit: async () => {
            nominated++;
          },
          receiver: (query) =>
            runOutsourceReceiverHttp(operator, query, async (input) => {
              expect(input).toEqual({
                selection: {
                  service_id: request.service_id,
                  service_hash: request.service_hash,
                },
                capability: request.capability,
              });
              const role = {
                revision: 3,
                role_id: "lead",
                agent_id: "reviewer",
                agent_version: 3,
              };
              const executor = {
                ...commission.executor,
                ...role,
                contact_role_id: role.role_id,
              };
              return buildOutsourceReceiver(
                input,
                current.routes,
                [{ room_id: request.room_id, room_revision: 8, roles: [role] }],
                executor,
                1,
              );
            }),
          accept: async (issued, fence) => {
            attempts++;
            await fence.refresh();
            sql.transaction(() => {
              assertOutsourceNativeAdmission(
                sql,
                host.principal,
                commission,
                issued.key,
                {
                  expected_revision: issued.expected_revision,
                  quote_hash: issued.quote_hash,
                },
                fence.assertCurrent,
              );
              admissions++;
            });
            // No accepting service or model is called. An admitted boundary is not a receipt.
            throw Error("test: no native acknowledgement");
          },
        },
        actor,
        binding,
      ),
  };
  const first = await runOutsourceAgentHttp(
    agent,
    { command: packet },
    runtime,
  );
  const ref = { room_id, proposal_id: first.proposal_id };
  const read = { ...ref, action: "status" };
  const original = await runOutsourceOwnerHttp(
    owner,
    { command: read, session },
    runtime,
  );
  expect(original.status).toBe("approval_required");
  expect([nominated, attempts, admissions]).toEqual([1, 0, 0]);
  const command = {
    ...ref,
    action: "approve",
    expected_revision: original.revision,
    request_hash: original.request_hash,
    quote_hash: commission.quote_hash,
    max_budget_micro_usd: commission.max_budget_micro_usd,
    expires_at_ms: 3000,
    idempotency_key: "approved_once",
  };
  await expect(
    runOutsourceOwnerHttp(owner, { command, session }, runtime),
  ).rejects.toThrow("test: no native acknowledgement");
  expect(
    (await runOutsourceOwnerHttp(owner, { command, session }, runtime)).status,
  ).toBe("issued");
  const result = await runOutsourceAgentHttp(agent, { command: read }, runtime);
  expect(result).toMatchObject({ status: "issued", authorizes_charge: false });
  expect([nominated, attempts, admissions]).toEqual([2, 1, 1]);
  expect(selected).toBeGreaterThan(0);
  const stored = JSON.stringify(
    sql.db.prepare("SELECT body FROM owner_outsource_v1").all(),
  );
  for (const secret of [
    "Bearer synthetic",
    "test-wallet",
    session.session_ref,
    commission.brief,
    "effect_1",
  ]) {
    expect(stored).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
});

it.each([
  ["art", "image"],
  ["video", "video"],
  ["live_avatar", "image"],
  ["live_avatar", "video"],
] as const)(
  "binds a private %s / %s quote to the current media operation without forwarding client or model context",
  (kind, output) => {
    const f = fixture(),
      { commission_id, brief, principal, session, max_budget_micro_usd } =
        f.commission;
    const capability =
      output === "image"
        ? ("art.image_generate" as const)
        : ("video.render" as const);
    const { pin_hash: _, ...textPins } = f.commission.executor;
    const pins = {
      ...textPins,
      kind,
      service_id: "service_" + kind,
      service_hash: hash(kind),
      role_name: "presenter",
      output_kind: kind === "live_avatar" ? "avatar" : output,
    };
    const executor = {
      ...pins,
      pin_hash: hash({ domain: "spawn.platform-room-executor.v1", ...pins }),
    };
    const media = {
      commission_id,
      client_key: "owner-only",
      principal,
      session,
      executor,
      brief,
      max_budget_micro_usd,
      expires_at_ms: 3900,
      ...(kind === "live_avatar" ? { media_output_kind: output } : {}),
    };
    const operation = {
      operation_kind: "media",
      principal,
      room_id: executor.room_id,
      request_hash: hash("private media input"),
      charge_max_micro_usd: "44",
      cost_max_micro_usd: "44",
      budget_scope_limit_micro_usd: max_budget_micro_usd,
      run_limit_micro_usd: max_budget_micro_usd,
      dispatch_by: 3800,
    };
    const read = (intent = {}, limits = {}) => {
      const media_intent = { ...media, ...intent },
        terms = { ...operation, ...limits };
      const quote_hash = hash({
        schema: "spawn.platform-service-quote.v1",
        principal,
        session,
        source_room_id: f.host.room_id,
        source_room_revision: 2,
        executor_pin_hash: executor.pin_hash,
        operation: terms,
        media_intent_hash: hash(media_intent),
        pricing_policy: "original_provider_cost_pass_through",
      });
      f.update(
        {
          work_decision: {
            ...f.goal.work_decision,
            required_capabilities: [capability],
          },
        },
        {
          ...f.commission,
          executor,
          media_intent,
          operation: terms,
          execution: undefined,
          quote_hash,
        },
      );
      return readOutsourceOriginals(f.host, {
        ...f.input,
        capability,
        service_id: executor.service_id,
        service_hash: executor.service_hash,
        quote_hash,
      });
    };
    const clean = read();
    expect(clean.local.quote).toMatchObject({
      cost_max_micro_usd: "44",
      expires_at_ms: 3800,
    });
    expect(JSON.stringify(clean)).not.toContain("owner-only");
    expect(JSON.stringify(clean)).not.toContain(brief);
    expect(() => read({ max_budget_micro_usd: "49" })).toThrow();
    expect(() => read({ expires_at_ms: 3700 })).toThrow();
    expect(() => read({ session: { ...session, session_epoch: 2 } })).toThrow();
    expect(() =>
      read({ executor: { ...executor, room_revision: 12 } }),
    ).toThrow();
    expect(() => read({ media_references: {} })).toThrow();
    expect(() => read({}, { room_id: "room_moved" })).toThrow();
    expect(() => read({}, { run_limit_micro_usd: "51" })).toThrow();
    expect(() => read({}, { charge_max_micro_usd: "47" })).toThrow();
  },
);
