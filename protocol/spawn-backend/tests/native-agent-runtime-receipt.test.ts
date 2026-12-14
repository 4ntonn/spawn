import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { hash, type SqlLike } from "../src/common";
import {
  observePrivateRunReceipt,
  privateRunReceiptInput,
  readPrivateRunPointer,
} from "../src/core/native-agent-runtime-receipt";
import { TestSql } from "./sql";
import { WorkspaceSessionFence } from "../src/session-fence";
import { workspacePrivateRunReceipt } from "../src/core/workspace-private-run-receipt";
import {
  privateRunReceiptResponse,
  type PrivateRunReceiptHost,
} from "../src/core/private-agent-receipt-http";

const room = "room_one";
const binding = "local_agent_" + "a".repeat(32);
const key = "room_agent_12345678";
const intent = {
  binding_id: binding,
  expected_revision: 4,
  lease_generation: 2,
  disclosure: "owner_brief_only",
  brief: "One private brief.",
};
const run_id = "local_run_" + "1".repeat(32);
const url =
  "https://app.test/api/v1/rooms/" +
  room +
  "/agents/" +
  binding +
  "/runs/receipt";
const headers = {
  "Idempotency-Key": key,
  "X-Spawn-Intent-SHA256": hash([key, hash(intent)]).slice(7),
};
const input = privateRunReceiptInput(new Request(url, { headers }));
let db: TestSql;
beforeEach(() => {
  db = new TestSql();
});
afterEach(() => { vi.restoreAllMocks(); db.db.close(); });

function fixture(cold = false) {
  const observe: SqlLike = {
    exec<T>(query: string, ...args: unknown[]) {
      if (!/^\s*SELECT\b/i.test(query))
        throw Error("Unexpected write: " + query);
      return db.exec<T>(query, ...args);
    },
  };
  if (!cold) {
    db.exec(
      "CREATE TABLE commands(route TEXT,key TEXT,body_hash TEXT,result TEXT,PRIMARY KEY(route,key))",
    );
    db.exec(
      "CREATE TABLE local_agent_runs_v1(id TEXT PRIMARY KEY,room TEXT,binding TEXT,body TEXT)",
    );
    db.exec(
      "INSERT INTO commands VALUES(?,?,?,?)",
      "room-agent-v1/run/" + room,
      key,
      hash(intent),
      JSON.stringify({ run_id }),
    );
    db.exec(
      "INSERT INTO local_agent_runs_v1 VALUES(?,?,?,?)",
      run_id,
      room,
      binding,
      JSON.stringify({
        run_id,
        room_id: room,
        binding_id: binding,
        lease_generation: 2,
        state: "completed",
        text: "Private output",
      }),
    );
  }
  return observe;
}

it("reads only the original pointer, without a brief or a second dispatch", () => {
  const sql = fixture();
  expect(readPrivateRunPointer(sql, input, 2)).toEqual({ run_id });
  expect(readPrivateRunPointer(sql, input, 2)).toEqual({ run_id });
  expect(db.db.prepare("SELECT total_changes() AS n").get()?.n).toBe(2);
});

it("keeps a cold workspace uninitialized", () => {
  const sql = fixture(true);
  expect(() => readPrivateRunPointer(sql, input, 2)).toThrow(
    "ROOM_AGENT_RUN_NOT_FOUND",
  );
  expect(db.db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
});

it("requires the precise intent, receipt scope and original lease", () => {
  const sql = fixture();
  for (const patch of [
    { key: "room_agent_12345679" },
    { room_id: "room_two" },
    { binding_id: "local_agent_" + "b".repeat(32) },
    { intent_sha256: hash([key, intent.brief]).slice(7) },
    {
      intent_sha256: hash([
        key,
        hash({ ...intent, expected_revision: 5 }),
      ]).slice(7),
    },
  ]) {
    expect(() => readPrivateRunPointer(sql, { ...input, ...patch }, 2)).toThrow(
      "ROOM_AGENT_RUN_NOT_FOUND",
    );
  }
  expect(() => readPrivateRunPointer(sql, input, 3)).toThrow(
    "ROOM_AGENT_RUN_NOT_FOUND",
  );
  db.exec(
    "UPDATE local_agent_runs_v1 SET body=json_set(body,'$.binding_id','other')",
  );
  expect(() => readPrivateRunPointer(sql, input, 2)).toThrow(
    "ROOM_AGENT_RUN_NOT_FOUND",
  );
});

it("accepts GET only, with both proofs outside the URL", () => {
  expect(() =>
    privateRunReceiptInput(
      new Request(url + "?key=not-permitted", { headers }),
    ),
  ).toThrow();
  expect(() =>
    privateRunReceiptInput(new Request(url, { headers, method: "POST" })),
  ).toThrow();
  expect(() => privateRunReceiptInput(new Request(url))).toThrow();
});

function currentOwner(kind: "byok" | "byoa" = "byok") {
  const sql = fixture();
  const scope = { owner_id: "owner_a", project_id: "project_a" };
  const principal = { ...scope, wallet_public_key: "1".repeat(32) };
  const origin = "https://app.test",
    token = "synthetic_session";
  const transaction = <T>(fn: () => T) => db.transaction(fn);
  const enrollment = {
    enrollment_version: "spawn.session-enrollment.v1" as const,
    activation_id: "fixture_activation",
    binding: {
      session_ref: "fixture_session",
      session_epoch: 1,
      scope,
      expires_at_ms: 5000,
    },
  };
  const fences = new WorkspaceSessionFence(db);
  fences.install(enrollment, scope, 1000);
  let signedIn = true;
  const auth = {
    beginSessionRevocation(value: string) {
      expect(value).toBe(token);
      fences.revoke({
        revocation_version: "spawn.session-revocation.v1",
        revocation_id: "fixture_revocation",
        binding: enrollment.binding,
        successor_epoch: 2,
      }, scope);
      signedIn = false;
    },
  };
  const skill_id = "summarize";
  const skillState = {
    skills: [{ skill_id, version: 1, dependency_digests: [] }],
    stage_instructions: {},
    local_capability_tags: [],
  };
  const skills_manifest_sha256 = hash(skillState).slice(7);
  const roomBody = {
    ...scope,
    room_id: room,
    visibility: "private",
    revision: 4,
    ...skillState,
    skills_manifest_sha256,
  };
  const pin = {
    kind,
    room_id: room,
    binding_id: binding,
    revision: 4,
    lease_generation: 2,
    skill_id,
    skills_manifest_sha256,
  };
  db.exec("CREATE TABLE workspace_identity(id INTEGER PRIMARY KEY,body TEXT)");
  db.exec(
    "INSERT INTO workspace_identity VALUES(1,?)",
    JSON.stringify(principal),
  );
  db.exec(
    "CREATE TABLE room_workspaces(room_id TEXT PRIMARY KEY,owner TEXT,project TEXT,body TEXT)",
  );
  db.exec(
    "INSERT INTO room_workspaces VALUES(?,?,?,?)",
    room,
    scope.owner_id,
    scope.project_id,
    JSON.stringify(roomBody),
  );
  db.exec(
    "CREATE TABLE room_lifecycle(room_id TEXT PRIMARY KEY,state TEXT,power_generation INTEGER,lease_generation INTEGER,skill_snapshot_hash TEXT)",
  );
  db.exec("INSERT INTO room_lifecycle VALUES(?,'running',1,2,NULL)", room);
  db.exec(
    "CREATE TABLE local_agent_bindings_v1(id TEXT PRIMARY KEY,room TEXT,revision INTEGER,active INTEGER,body TEXT)",
  );
  db.exec(
    "INSERT INTO local_agent_bindings_v1 VALUES(?,?,4,1,?)",
    binding,
    room,
    JSON.stringify(pin),
  );
  const session = { principal, binding: enrollment.binding };
  const read = (now = 1000) =>
    db.transaction(() => observePrivateRunReceipt(sql, session, input, now));
  const host: PrivateRunReceiptHost = {
    now: () => 1000,
    async observeSession(request) {
      if (!signedIn || request !== origin) return null;
      return transaction(() => {
        WorkspaceSessionFence.assertExistingWorkspaceSession(sql, session.binding, scope, 1000);
        return structuredClone(session);
      });
    },
    async readExisting(workspace, current, query) {
      if (workspace !== "owner_a:project_a") return null;
      return db.transaction(() =>
        observePrivateRunReceipt(sql, current, query, 1000),
      );
    },
  };
  return { read, host, auth, token, session, observe: sql };
}

it.each(["byoa", "byok"] as const)(
  "recovers an existing %s receipt with no provider, grant or allowance store",
  (kind) => {
    const { read } = currentOwner(kind);
    const before = db.db.prepare("SELECT total_changes() AS n").get();
    expect(read()).toEqual({ run_id });
    expect(read()).toEqual({ run_id });
    expect(() => read(5000)).toThrow("SESSION_EXPIRED");
    expect(db.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
  },
);

it.each([
  "UPDATE workspace_identity SET body=json_set(body,'$.wallet_public_key','changed')",
  "UPDATE room_workspaces SET owner='other'",
  "UPDATE room_workspaces SET project='other'",
  "UPDATE room_workspaces SET body=json_set(body,'$.owner_id','other')",
  "UPDATE room_workspaces SET body=json_set(body,'$.visibility','public')",
  "UPDATE room_workspaces SET body=json_set(body,'$.is_canonical_platform_room',1)",
  "UPDATE room_workspaces SET body=json_set(body,'$.revision',5)",
  "UPDATE room_workspaces SET body=json_set(body,'$.skills[0].version',2)",
  "UPDATE local_agent_bindings_v1 SET active=0",
  "UPDATE local_agent_bindings_v1 SET revision=3",
  "UPDATE local_agent_bindings_v1 SET body=json_set(body,'$.binding_id','changed')",
  "UPDATE local_agent_bindings_v1 SET body=json_set(body,'$.lease_generation',1)",
  "UPDATE local_agent_bindings_v1 SET body=json_set(body,'$.skills_manifest_sha256','changed')",
  "UPDATE room_lifecycle SET state='off'",
  "UPDATE room_lifecycle SET lease_generation=3",
  "DELETE FROM workspace_session_fences",
  "DROP TABLE room_workspaces",
])("holds the pointer after loss of authority: %s", (change) => {
  const { read } = currentOwner();
  expect(read()).toEqual({ run_id });
  db.exec(change);
  expect(() => read()).toThrow();
});

async function response(
  host: PrivateRunReceiptHost,
  extra: Record<string, string> = {},
) {
  const response = await privateRunReceiptResponse(
    new Request(url, { headers: { ...headers, ...extra } }),
    { APP_ORIGIN: "https://app.test" },
    host,
  );
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.text();
  for (const privateValue of [
    key,
    intent.brief,
    headers["X-Spawn-Intent-SHA256"],
    "Private output",
    "synthetic_session",
  ])
    expect(body).not.toContain(privateValue);
  return { status: response.status, body: JSON.parse(body) };
}

it("fences both sides of the owner-boundary read and returns the pointer only", async () => {
  const { host } = currentOwner();
  const before = db.db.prepare("SELECT total_changes() AS n").get();
  const { body, status } = await response(host);
  expect(status).toBe(200);
  expect(body.data).toEqual({ run_id });
  expect(db.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
});

it("holds when the existing-only storage entry is unavailable", async () => {
  const { host } = currentOwner();
  delete host.readExisting;
  expect((await response(host)).status).toBe(503);
});

it("withholds a previously resolved pointer after session revocation", async () => {
  const { host, auth, token } = currentOwner();
  const read = host.readExisting!;
  host.readExisting = async (...args) => {
    const result = await read(...args);
    auth.beginSessionRevocation(token);
    return result;
  };
  const { status, body } = await response(host);
  expect(status).toBe(401);
  expect(JSON.stringify(body)).not.toContain(run_id);
});

it("never touches Workspace for foreign origins, bearer tokens or signed-out users", async () => {
  const { host } = currentOwner();
  let reads = 0;
  host.readExisting = async () => {
    reads++;
    return { run_id };
  };
  expect(
    (await response(host, { Origin: "https://foreign.test" })).status,
  ).toBe(403);
  expect((await response(host, { Authorization: "Bearer test" })).status).toBe(
    403,
  );
  host.observeSession = async () => null;
  expect((await response(host)).status).toBe(401);
  expect(reads).toBe(0);
});

it("does not echo a key, RPC diagnostic or unexpected output", async () => {
  const { host } = currentOwner();
  host.readExisting = async () => null;
  expect((await response(host)).status).toBe(404);
  host.readExisting = async () => ({ run_id, text: "Private output" });
  expect((await response(host)).status).toBe(503);
  host.readExisting = async () => {
    throw Error(key);
  };
  expect((await response(host)).status).toBe(503);
});

it("does not mistake an invalid clock for current authority", async () => {
  const { host } = currentOwner();
  host.now = () => Number.NaN;
  let reads = 0;
  host.readExisting = async () => {
    reads++;
    return { run_id };
  };
  expect((await response(host)).status).toBe(401);
  expect(reads).toBe(0);
});
it("holds a current but different managed session after a concurrent change", async () => {
  const { host } = currentOwner();
  const observe = host.observeSession;
  let counter = 0;
  host.observeSession = async (origin) => {
    const snapshot = await observe(origin);
    if (++counter === 2 && snapshot) snapshot.binding.session_ref = "session_b";
    return snapshot;
  };
  expect((await response(host)).status).toBe(401);
  expect(counter).toBe(2);
});

it("accepts the independently encoded full-intent proof, not a legacy brief digest", () => {
  // Compact, sorted UTF-8 JSON, SHA-256. Prefix only the inner digest.
  const proof =
    "95375b2757617144869b73c0e50cb839dbeada6d3df9f7904d25ba5f1358d560";
  expect(headers["X-Spawn-Intent-SHA256"]).toBe(proof);
  const query = privateRunReceiptInput(
    new Request(url, {
      headers: { ...headers, "X-Spawn-Intent-SHA256": proof },
    }),
  );
  expect(readPrivateRunPointer(fixture(), query, 2)).toEqual({ run_id });
});


it("checks a cold actor identity and uses only the existing receipt entry", () => {
  const { session, observe } = currentOwner();
  vi.spyOn(Date, "now").mockReturnValue(1000);
  let transactions = 0;
  const storage = {
    sql: observe,
    transactionSync<T>(read: () => T): T {
      transactions++;
      return db.transaction(read);
    },
  };
  const namespaces = { idFromName: (name: string) => ({ toString: () => name }) };
  const before = db.db.prepare("SELECT total_changes() AS n").get();
  expect(workspacePrivateRunReceipt({ id: { toString: () => "owner_a:project_a" }, storage }, namespaces, session, input)).toEqual({ run_id });
  expect(transactions).toBe(1);
  expect(workspacePrivateRunReceipt({ id: { toString: () => "foreign:project_a" }, storage }, namespaces, session, input)).toBeNull();
  expect(transactions).toBe(1);
  expect(workspacePrivateRunReceipt({ id: { toString: () => "owner_a:project_a" }, storage }, namespaces, session, { ...input, key: "absent" })).toBeNull();
  expect(db.db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
});

it("does not initialize the fence when an existing-session observation has no tables", () => {
  const scope = { owner_id: "owner_a", project_id: "project_a" };
  const binding = { session_ref: "fixture_session", session_epoch: 1, scope, expires_at_ms: 5000 };
  const observe = fixture(true);
  expect(() => WorkspaceSessionFence.assertExistingWorkspaceSession(observe, binding, scope, 1000)).toThrow("SESSION_FENCE_REQUIRED");
  expect(db.db.prepare("SELECT name FROM sqlite_master").all()).toEqual([]);
});
