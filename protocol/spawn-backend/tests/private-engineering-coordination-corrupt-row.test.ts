import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
// @ts-expect-error -- untyped ESM module
import { PrivateEngineeringCoordination } from "../src/core/private-engineering-coordination.mjs";

const canonical = (v: unknown): string =>
  v === null || typeof v === "string" || typeof v === "boolean" || typeof v === "number"
    ? JSON.stringify(v)
    : Array.isArray(v)
      ? "[" + v.map(canonical).join(",") + "]"
      : "{" +
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + canonical((v as Record<string, unknown>)[k]))
          .join(",") +
        "}";
const H = (v: unknown) =>
  "sha256:" +
  createHash("sha256")
    .update(typeof v === "string" ? v : canonical(v))
    .digest("hex");

const engineering = {
  owner_id: "eng-owner",
  project_id: "eng-proj",
  room_id: "eng-room",
  room_revision: 1,
};
const coordinator = {
  owner_id: "coord-owner",
  project_id: "coord-proj",
  installation_id: "coord-inst",
  bot_id: "coord-bot",
  client_id: "coord-client",
  grant_epoch: 1,
  room_policy_revision: 1,
  room_id: "coord-room",
};
const executor = {
  owner_id: engineering.owner_id,
  project_id: engineering.project_id,
  installation_id: "exec-inst",
  bot_id: "exec-bot",
  client_id: "exec-client",
  grant_epoch: 1,
  room_policy_revision: 1,
  room_id: engineering.room_id,
};
const brief = "Benchmark test brief.";
const baseTerms = {
  version: "spawn.private-engineering-coordination.v1",
  task_ref: "task-1",
  engineering,
  coordinator,
  executor,
  repository: "example/spawn",
  commit: "a".repeat(40),
  brief_sha256: H(brief),
  delivery_ms: 60_000,
  expires_at_ms: 200_000,
};

function createFixture() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  let depth = 0;
  const atomic = <T,>(fn: () => T): T => {
    if (depth) return fn();
    depth++;
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    } finally {
      depth--;
    }
  };
  const owners = new Map([
    ["eng-session", { owner_id: engineering.owner_id, project_id: engineering.project_id }],
    ["coord-session", { owner_id: coordinator.owner_id, project_id: coordinator.project_id }],
  ]);
  const installs = new Map([
    [
      coordinator.installation_id,
      {
        ...coordinator,
        state: "active",
        room_ids: [coordinator.room_id],
        scopes: ["engineering:coordinate"],
        expires_at_ms: 300_000,
      },
    ],
    [
      executor.installation_id,
      {
        ...executor,
        state: "active",
        room_ids: [executor.room_id],
        scopes: ["jobs:read_assigned", "jobs:accept", "jobs:progress", "jobs:submit", "artifacts:write_job"],
        expires_at_ms: 300_000,
      },
    ],
  ]);
  const principal = {
    ...coordinator,
    grant_id: coordinator.installation_id,
    room_ids: [coordinator.room_id],
    job_ids: [],
    scopes: ["engineering:coordinate"],
    expires_at_ms: 50_000,
  };
  const ports = {
    owner: (s: string) => owners.get(s),
    principal: (s: string) => (s === "coord-token" ? principal : null),
    room: () => ({
      owner_id: engineering.owner_id,
      project_id: engineering.project_id,
      room_id: engineering.room_id,
      revision: engineering.room_revision,
      visibility: "private",
      kind: "coding",
    }),
    installation: (_owner: unknown, id: string) => installs.get(id) ?? null,
  };
  const store = new PrivateEngineeringCoordination({
    sql,
    atomic,
    canonicalJson: canonical,
    hash: H,
    ports,
    assignments: { read: () => null, view: () => null, create: () => null },
    now: () => 1000,
  });
  return { store, sql, close: () => db.close() };
}

for (const body of ["{not valid json", "null", "[]", "{}"]) {
  test(`a stored grant body of ${body} is refused with PRIVATE_ENGINEERING_ORIGINAL_CHANGED`, () => {
    const f = createFixture();
    try {
      const g = f.store.offer("eng-session", baseTerms);
      f.sql.exec("UPDATE private_engineering_coordination_v1 SET body=? WHERE id=?", body, g.grant_id);
      const code = "PRIVATE_ENGINEERING_ORIGINAL_CHANGED";
      expect(() => f.store.offer("eng-session", baseTerms)).toThrow(code);
      expect(() => f.store.accept("coord-session", g.grant_id)).toThrow(code);
      expect(() => f.store.revoke("eng-session", g.grant_id)).toThrow(code);
      expect(() => f.store.request("coord-token", g.grant_id)).toThrow(code);
      expect(() => f.store.status("coord-token", g.grant_id)).toThrow(code);
      expect(() => f.store.reviewOriginal(g.grant_id)).toThrow(code);
    } finally {
      f.close();
    }
  });
}

test("a sound stored grant still loads", () => {
  const f = createFixture();
  try {
    const g = f.store.offer("eng-session", baseTerms);
    expect(f.store.offer("eng-session", baseTerms).grant_id).toBe(g.grant_id);
    expect(f.store.accept("coord-session", g.grant_id).state).toBe("approved");
    expect(f.store.request("coord-token", g.grant_id).state).toBe("requested");
  } finally {
    f.close();
  }
});

// A stored row whose terms object hashes to its id but has no engineering /
// coordinator / executor: #load used to accept it, and #live then threw a
// raw TypeError from scope(t.engineering) in reviewOriginal.
test("a stored grant whose terms object lacks engineering fails closed with PRIVATE_ENGINEERING_ORIGINAL_CHANGED", () => {
  const f = createFixture();
  try {
    const terms = { expires_at_ms: 200_000 };
    const id = H(terms);
    const row = {
      id,
      terms,
      state: "dispatched",
      requested_at_ms: 1000,
      original: { assignment_id: "x", assignment_hash: "y" },
    };
    f.sql.exec(
      "INSERT INTO private_engineering_coordination_v1 VALUES(?,?,?,?,?,?,?)",
      id,
      "task-key-variant-a",
      "eng-owner",
      "eng-proj",
      200_000,
      "dispatched",
      canonical(row),
    );
    const code = "PRIVATE_ENGINEERING_ORIGINAL_CHANGED";
    expect(() => f.store.accept("coord-session", id)).toThrow(code);
    expect(() => f.store.revoke("eng-session", id)).toThrow(code);
    expect(() => f.store.request("coord-token", id)).toThrow(code);
    expect(() => f.store.status("coord-token", id)).toThrow(code);
    expect(() => f.store.dispatch("eng-session", id, brief)).toThrow(code);
    expect(() => f.store.reviewOriginal(id)).toThrow(code);
  } finally {
    f.close();
  }
});

// Same shape hole with a valid coordinator pin but no engineering: accept,
// request, status and reviewOriginal all threw the raw TypeError.
test("a stored grant whose terms pin a valid coordinator but lack engineering fails closed with PRIVATE_ENGINEERING_ORIGINAL_CHANGED", () => {
  const f = createFixture();
  try {
    const terms = { expires_at_ms: 200_000, coordinator };
    const id = H(terms);
    const row = { id, terms, state: "approved", requested_at_ms: null, original: null };
    f.sql.exec(
      "INSERT INTO private_engineering_coordination_v1 VALUES(?,?,?,?,?,?,?)",
      id,
      "task-key-variant-b",
      "eng-owner",
      "eng-proj",
      200_000,
      "approved",
      canonical(row),
    );
    const code = "PRIVATE_ENGINEERING_ORIGINAL_CHANGED";
    expect(() => f.store.accept("coord-session", id)).toThrow(code);
    expect(() => f.store.revoke("eng-session", id)).toThrow(code);
    expect(() => f.store.request("coord-token", id)).toThrow(code);
    expect(() => f.store.status("coord-token", id)).toThrow(code);
    expect(() => f.store.dispatch("eng-session", id, brief)).toThrow(code);
    expect(() => f.store.reviewOriginal(id)).toThrow(code);
  } finally {
    f.close();
  }
});
