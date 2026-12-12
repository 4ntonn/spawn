import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM module
import { PrivateEngineeringCoordination, isEngineeringReviewVerification } from "../src/core/private-engineering-coordination.mjs";
import { canonicalJson } from "../src/core/research-exchange.mjs";

const hash = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");

function makeHarness() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  const coord = new PrivateEngineeringCoordination({
    sql,
    atomic: (fn: () => unknown) => fn(),
    canonicalJson,
    hash,
    ports: {
      owner: () => ({ owner_id: "owner-eng", project_id: "proj-eng" }),
      room: () => null,
      installation: () => null,
      principal: () => null,
    },
    assignments: { read: () => null, create: () => null, view: () => ({ availability: "queued" }) },
    now: () => 1_700_000_000_000,
  });
  return { db, coord };
}

describe("private-engineering-coordination hostile proxy, getter, and canonicalization guards", () => {
  it("returns false from isEngineeringReviewVerification for revoked proxies and throwing getters", () => {
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();
    expect(isEngineeringReviewVerification(revocable.proxy)).toBe(false);

    const throwingEntry = Object.defineProperty({ node_version: "v20.11.0" }, "entry_point", {
      enumerable: true,
      get() {
        throw revocable.proxy;
      },
    });
    expect(isEngineeringReviewVerification(throwingEntry)).toBe(false);

    const throwingNode = Object.defineProperty({ entry_point: "scripts/verify.mjs" }, "node_version", {
      enumerable: true,
      get() {
        throw new TypeError("getter boom");
      },
    });
    expect(isEngineeringReviewVerification(throwingNode)).toBe(false);
  });

  it("normalizes revoked proxy, throwing getter, and non-canonical offer() terms to PRIVATE_ENGINEERING_TERMS", () => {
    const { db, coord } = makeHarness();
    try {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();

      expect(() => coord.offer({}, revocable.proxy)).toThrow("PRIVATE_ENGINEERING_TERMS");
      expect(() => coord.offer({}, { bad: Number.NaN })).toThrow("PRIVATE_ENGINEERING_TERMS");
      expect(() => coord.offer({}, { bad: 1n })).toThrow("PRIVATE_ENGINEERING_TERMS");

      const throwingRaw = Object.defineProperty({}, "version", {
        enumerable: true,
        get() {
          throw revocable.proxy;
        },
      });
      expect(() => coord.offer({}, throwingRaw)).toThrow("PRIVATE_ENGINEERING_TERMS");

      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      expect(() => coord.offer({}, cyclic)).toThrow("PRIVATE_ENGINEERING_TERMS");
    } finally {
      db.close();
    }
  });

  it("normalizes corrupted rows whose terms fail canonicalJson in #load() to PRIVATE_ENGINEERING_ORIGINAL_CHANGED", () => {
    const { db, coord } = makeHarness();
    try {
      const grantId = hash("corrupt-deep-row");
      let deep: Record<string, unknown> = { leaf: 1 };
      for (let i = 0; i < 40; i++) deep = { nested: deep };
      const body = JSON.stringify({ id: grantId, terms: deep, state: "offered", requested_at_ms: null, original: null });
      db.prepare(
        "INSERT INTO private_engineering_coordination_v1(id,task_key,owner,project,expires,state,body) VALUES(?,?,?,?,?,?,?)",
      ).run(grantId, hash("task-key"), "owner-eng", "proj-eng", 1_700_000_999_999, "offered", body);

      expect(() => coord.accept({}, grantId)).toThrow("PRIVATE_ENGINEERING_ORIGINAL_CHANGED");
    } finally {
      db.close();
    }
  });
});
