import { assert, hash, iso, rows, type SqlLike } from "../../src/common";
import type { AgentProfile, ModelRoute, Principal } from "../../src/contracts";
import type { RoomConfig, RoomCreateRequest, RoomWorkspace } from "../../src/room-contracts";
import { WorkspaceSessionFence, type CoreSessionBinding } from "../../src/session-fence";
import { discoveryWorkspace } from "../../../src/api/discoveryWorkspace";
import { forkCatalogueRoom, saveRoomSkills, type RoomForkStoragePort } from "../../src/core/room-fork-store";
import type { LifecycleRunHost, RoomDefinitionRoomPort } from "../../src/core/room-lifecycle-ports";
import type { PlatformSeedRoomPort, PlatformSeedWorkspacePort } from "../../src/core/platform-room-seed-ports";
import { buildPlatformRoomSeedPacket, platformSeedAgentKey } from "../../../src/features/platformRooms/platformRoomSeedPlan";
import { platformRoomSeedsV1 } from "../../../src/features/platformRooms/platformRoomSeeds.v1";
import { platformSeedScope, type PlatformRoomSeedConfiguration } from "../../src/core/platform-room-seed-contracts";
import { TestSql } from "../sql";

function initialConfig(kind: RoomCreateRequest["kind"]): RoomConfig {
  switch (kind) {
    case "coding": return { kind, language: null, repository_label: null };
    case "art": return { kind, style_notes: "" };
    case "video": return { kind, storyboard: "", shots: [] };
    case "research": return { kind, questions: [], citation_policy: "provided_sources_only" };
    case "live_avatar": return { kind, persona: "", scene: "", feed_mode: "text" };
    case "trading": return { kind, mode: "paper", preset: "index_allocation_v1" };
  }
}

/** Synthetic installation with real SQLite transactions and the exported native
 * session fence. It exposes no provider, funding, wallet or network callback. */
export function backroomsFixture(project = "fixture_project", existing?: TestSql) {
  const sql = existing ?? new TestSql();
  const scope = { owner_id: "fixture_owner", project_id: project };
  const principal: Principal = { ...scope, wallet_public_key: "11111111111111111111111111111111" };
  let now = 1000;
  const session: CoreSessionBinding = { session_ref: "session_" + project,
    scope, session_epoch: 1, expires_at_ms: 1000000 };
  const sessionFence = new WorkspaceSessionFence(sql);
  sessionFence.install({ enrollment_version: "spawn.session-enrollment.v1",
    activation_id: "activation_" + project, binding: session }, scope, now);
  sql.exec("CREATE TABLE IF NOT EXISTS room_workspaces(room_id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,body TEXT NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS commands(route TEXT NOT NULL,key TEXT NOT NULL,body_hash TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(route,key))");
  sql.exec("CREATE TABLE IF NOT EXISTS fixture_agents(id TEXT PRIMARY KEY,body TEXT NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS fixture_sequences(kind TEXT PRIMARY KEY,n INTEGER NOT NULL)");
  sql.exec("CREATE TABLE IF NOT EXISTS fixture_events(room TEXT,event TEXT,body TEXT)");
  sql.exec("CREATE TABLE IF NOT EXISTS fixture_policies(run TEXT PRIMARY KEY,body TEXT NOT NULL)");
  const effects = { provider_calls: 0, spend_micro_usd: 0, dispatches: 0 };
  const nextId = (kind: string) => {
    sql.exec("INSERT INTO fixture_sequences(kind,n) VALUES(?,1) ON CONFLICT(kind) DO UPDATE SET n=n+1", kind);
    const serial = rows<{ n: number }>(sql, "SELECT n FROM fixture_sequences WHERE kind=?", kind)[0].n;
    return kind + "_" + hash({ kind, serial, scope }).slice(7, 39);
  };
  const assertSqlAuthority = (value: SqlLike) => assert(value === sql, "WORKSPACE_SQL_SCOPE_MISMATCH", 403);
  const route: ModelRoute = { route_id: "fixture_openrouter", provider: "openrouter", model: "fixture",
    transport: "gateway", purpose: "generation", supported_output_schema: "spawn_action_v1",
    input_token_limit: 8192, output_token_limit: 1024, enabled: true, configured: true,
    available: true, unavailable_reason: null, pricing_version: "fixture",
    input_micro_usd_per_token: "1", output_micro_usd_per_token: "1" };
  const workspace: PlatformSeedWorkspacePort & LifecycleRunHost = {
    principal, routes: [route], assertSqlAuthority,
    atomic: (work) => sql.transaction(work),
    readWithSession: (binding, work) => sql.transaction(() => {
      sessionFence.assertCurrent(binding as CoreSessionBinding, scope, now);
      const result = work();
      sessionFence.assertCurrent(binding as CoreSessionBinding, scope, now);
      return result;
    }),
    lookupCommand: <T>(path: string, key: string, input: unknown) => {
      const row = rows<{ body_hash: string; result: string }>(sql,
        "SELECT body_hash,result FROM commands WHERE route=? AND key=?", path, key)[0];
      if (!row) return undefined;
      assert(row.body_hash === hash(input), "IDEMPOTENCY_KEY_REUSED", 409);
      return JSON.parse(row.result) as T;
    },
    command: <T>(path: string, key: string, input: unknown, work: () => T) => sql.transaction(() => {
      const previous = workspace.lookupCommand<T>(path, key, input);
      if (previous) return previous;
      const result = work();
      sql.exec("INSERT INTO commands VALUES(?,?,?,?)", path, key, hash(input), JSON.stringify(result));
      return structuredClone(result);
    }),
    createAgent(input) {
      const agent: AgentProfile = { ...input, ...scope, agent_id: nextId("agent"), version: 1,
        status: "active", created_at: iso(now), updated_at: iso(now), verified_mint_address: null };
      sql.exec("INSERT INTO fixture_agents VALUES(?,?)", agent.agent_id, JSON.stringify(agent));
      return agent;
    },
    getAgent(id) {
      const row = rows<{ body: string }>(sql, "SELECT body FROM fixture_agents WHERE id=?", id)[0];
      assert(row, "AGENT_NOT_FOUND", 404);
      const agent = JSON.parse(row.body) as AgentProfile;
      assert(agent.owner_id === scope.owner_id && agent.project_id === scope.project_id, "AGENT_NOT_OWNER", 403);
      return agent;
    },
    nowTimestamp: () => now,
    withPrivateRoomTask: (_room, work) => work(),
    roomRunPolicy(run) {
      const row = rows<{ body: string }>(sql, "SELECT body FROM fixture_policies WHERE run=?", run)[0];
      return row ? JSON.parse(row.body) : undefined;
    },
    setRoomRunPolicy(run, policy) {
      const prior = workspace.roomRunPolicy(run);
      assert(!prior || hash(prior) === hash(policy), "ROOM_RUN_POLICY_CHANGED", 409);
      if (!prior) sql.exec("INSERT INTO fixture_policies VALUES(?,?)", run, JSON.stringify(policy));
    },
    assertRoomExecution(run) { assert(workspace.roomRunPolicy(run), "ROOM_RUN_POLICY_REQUIRED", 403); },
    admittedRuns: () => rows<{ run: string }>(sql, "SELECT run FROM fixture_policies").map(({ run }) => ({ run_id: run })),
  };
  const rooms: PlatformSeedRoomPort & RoomDefinitionRoomPort & RoomForkStoragePort = {
    principal, assertSqlAuthority,
    atomic: (work) => sql.transaction(work),
    assertDiscoveryScope(host) { host.assertSqlAuthority(sql); },
    create(input) {
      const count = rows<{ n: number }>(sql, "SELECT COUNT(*) AS n FROM room_workspaces WHERE owner=? AND project=?",
        scope.owner_id, scope.project_id)[0].n;
      assert(count < 50, "ROOM_LIMIT_REACHED", 409);
      const room: RoomWorkspace = { ...input, room_id: nextId("room"), project_id: project, revision: 1,
        config: input.config ?? initialConfig(input.kind), roles: [], context: [], linked_tasks: [], artifacts: [],
        capabilities: [], session: null, created_at: iso(now), updated_at: iso(now) };
      rooms.put(room);
      return structuredClone(room);
    },
    createOwned: (input, host) => rooms.enrollPrivate(rooms.create(input).room_id, host),
    stored(id) {
      const row = rows<{ body: string; owner: string; project: string }>(sql,
        "SELECT owner,project,body FROM room_workspaces WHERE room_id=?", id)[0];
      assert(row && row.owner === scope.owner_id && row.project === project, "ROOM_NOT_OWNER", 403);
      return JSON.parse(row.body) as RoomWorkspace;
    },
    get: (id) => rooms.stored(id),
    checked(id, expected) { const room = rooms.stored(id); assert(room.revision === expected, "ROOM_VERSION_CONFLICT", 409); return room; },
    put(room) {
      assert(room.project_id === project, "ROOM_NOT_OWNER", 403);
      sql.exec("INSERT INTO room_workspaces VALUES(?,?,?,?) ON CONFLICT(room_id) DO UPDATE SET body=excluded.body",
        room.room_id, scope.owner_id, project, JSON.stringify(room));
    },
    event(id, kind, data) { sql.exec("INSERT INTO fixture_events VALUES(?,?,?)", id, kind, JSON.stringify(data)); },
    changed(room, kind, data) {
      room.revision += 1; room.updated_at = iso(now); rooms.put(room); rooms.event(room.room_id, kind, data);
      return structuredClone(room);
    },
    patch: (id, input) => rooms.changed(rooms.checked(id, input.expected_revision), "room.updated", {}),
    enrollPrivate(id, host) {
      host.assertSqlAuthority(sql); const room = rooms.stored(id);
      assert(room.visibility === "private", "PRIVATE_ROOM_REQUIRED", 403);
      room.workspace_access_policy = "owner_only"; rooms.put(room); return room;
    },
    assertStandardForkSource() { assert(false, "LIVE_WORKSPACE_FORK_FORBIDDEN", 403); },
    forkCatalogue: (source, name, host) => forkCatalogueRoom(rooms, source, name, host),
    saveSkills: (id, revision, skills) => saveRoomSkills(rooms, id, revision, skills),
    listWorkflows: () => [],
    assignRole(id, input, agent) {
      const room = rooms.checked(id, input.expected_revision);
      assert(agent.version === input.expected_agent_version && agent.owner_id === scope.owner_id &&
        agent.project_id === project, "AGENT_NOT_OWNER", 403);
      room.roles.push({ role_id: nextId("role"), role: input.role, agent_id: agent.agent_id,
        agent_version: agent.version, assigned_at: iso(now) });
      return rooms.changed(room, "room.role_assigned", {});
    },
    installDiscovery(id, revision, state, roster) {
      const room = rooms.checked(id, revision);
      assert(!room.discovery && !room.roles.length && room.visibility === "private", "DISCOVERY_ROOM_NOT_EMPTY", 409);
      discoveryWorkspace.parse(state);
      for (const { agent, nativeRole } of roster) {
        workspace.getAgent(agent.agent_id);
        room.roles.push({ role_id: nextId("role"), role: nativeRole ?? "specialist",
          agent_id: agent.agent_id, agent_version: agent.version, assigned_at: iso(now) });
      }
      room.discovery = state;
      return rooms.changed(room, "room.discovery_created", { template_id: state.templateId });
    },
  };
  const configuration: PlatformRoomSeedConfiguration = { operator: principal,
    source_artifact_sha256: "a".repeat(64), publish_catalogue: true,
    packet: buildPlatformRoomSeedPacket({ scope: platformSeedScope(principal),
      model_route_ids: Object.fromEntries(platformRoomSeedsV1.templates.flatMap((t) =>
        t.roles.map((r) => [platformSeedAgentKey(t.seed_id, r.role), route.route_id]))) }) };
  return { sql, workspace, rooms, session, sessionFence, scope, principal, effects, configuration,
    setTime(value: number) { now = value; },
    revoke() { sessionFence.revoke({ revocation_version: "spawn.session-revocation.v1",
      revocation_id: "revocation_" + project, binding: session, successor_epoch: 2 }, scope); },
    createRoom: () => rooms.create({ name: "Fixture", description: "", brief: "", visibility: "private", kind: "coding" }),
    counts: () => ({ rooms: rows<{ n: number }>(sql, "SELECT COUNT(*) AS n FROM room_workspaces")[0].n,
      agents: rows<{ n: number }>(sql, "SELECT COUNT(*) AS n FROM fixture_agents")[0].n,
      commands: rows<{ n: number }>(sql, "SELECT COUNT(*) AS n FROM commands")[0].n }),
    close: () => sql.db.close(),
  };
}
