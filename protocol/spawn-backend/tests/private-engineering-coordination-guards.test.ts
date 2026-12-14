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

function createFixture(opts: {
  installExpiry?: unknown;
  principalExpiry?: unknown;
  clock?: () => unknown;
} = {}) {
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
  let nowVal: unknown = 1000;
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
        expires_at_ms: opts.installExpiry ?? 300_000,
      },
    ],
    [
      executor.installation_id,
      {
        ...executor,
        state: "active",
        room_ids: [executor.room_id],
        scopes: [
          "jobs:read_assigned",
          "jobs:accept",
          "jobs:progress",
          "jobs:submit",
          "artifacts:write_job",
        ],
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
    expires_at_ms: opts.principalExpiry ?? 50_000,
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
  const assignments = { read: () => null, view: () => null, create: () => null };
  const store = new PrivateEngineeringCoordination({
    sql,
    atomic,
    canonicalJson: canonical,
    hash: H,
    ports,
    assignments,
    now: opts.clock ?? (() => nowVal),
  });
  return { store, setNow: (v: unknown) => { nowVal = v; }, close: () => db.close() };
}

test("offer rejects dot-segment traversal repository names", () => {
  const f = createFixture();
  try {
    for (const badRepo of ["../..", "./.", "owner/..", "../repo", "owner/.", "./repo"]) {
      expect(() => f.store.offer("eng-session", { ...baseTerms, repository: badRepo })).toThrow(
        "PRIVATE_ENGINEERING_TERMS",
      );
    }
  } finally {
    f.close();
  }
});

test("installation and coordinator principal reject non-safe-integer expires_at_ms", () => {
  for (const badExpiry of [Infinity, "9999999999999", 300_000.5]) {
    const f1 = createFixture({ installExpiry: badExpiry });
    try {
      expect(() => f1.store.offer("eng-session", baseTerms)).toThrow(
        "PRIVATE_ENGINEERING_INSTALLATION",
      );
    } finally {
      f1.close();
    }

    const f2 = createFixture({ principalExpiry: badExpiry });
    try {
      const g = f2.store.offer("eng-session", baseTerms);
      f2.store.accept("coord-session", g.grant_id);
      expect(() => f2.store.request("coord-token", g.grant_id)).toThrow(
        "PRIVATE_ENGINEERING_COORDINATOR",
      );
    } finally {
      f2.close();
    }
  }
});

test("request rejects invalid non-integer clock without corrupting durable grant state", () => {
  const f = createFixture();
  try {
    const g = f.store.offer("eng-session", baseTerms);
    f.store.accept("coord-session", g.grant_id);
    f.setNow(-1);
    expect(() => f.store.request("coord-token", g.grant_id)).toThrow(
      "PRIVATE_ENGINEERING_CLOCK",
    );
    // Grant must remain intact and loadable once clock is valid again
    f.setNow(2000);
    expect(f.store.request("coord-token", g.grant_id).state).toBe("requested");
  } finally {
    f.close();
  }
});

test("clock fails closed on zero, non-callable, or throwing clocks with PRIVATE_ENGINEERING_CLOCK", () => {
  const zero = createFixture({ clock: () => 0 });
  try {
    expect(() => zero.store.offer("eng-session", baseTerms)).toThrow(
      "PRIVATE_ENGINEERING_CLOCK",
    );
  } finally {
    zero.close();
  }

  const throwing = createFixture({
    clock: () => {
      throw new Error("clock unavailable");
    },
  });
  try {
    expect(() => throwing.store.offer("eng-session", baseTerms)).toThrow(
      "PRIVATE_ENGINEERING_CLOCK",
    );
  } finally {
    throwing.close();
  }

  const nonCallable = createFixture({ clock: "not-a-function" as unknown as () => unknown });
  try {
    expect(() => nonCallable.store.offer("eng-session", baseTerms)).toThrow(
      "PRIVATE_ENGINEERING_CLOCK",
    );
  } finally {
    nonCallable.close();
  }
});
