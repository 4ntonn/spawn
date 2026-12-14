import { afterEach, describe, expect, it, vi } from "vitest";
import { hash, rows } from "../../src/common";
import { LifecycleWorkspaceStore, requireRoomCapacity, roomLeaseCurrent, roomLifecyclePhase } from "../../src/core/room-lifecycle";
import { power } from "../../src/core/room-lifecycle-observation";
import { roomLifecycleCommand } from "../../src/core/room-lifecycle-contracts";
import { roomLifecycleRequest } from "../../src/core/room-lifecycle-request";
import type { LifecycleStrategyRun, RoomLifecycleStrategyPort, RoomRunPolicy } from "../../src/core/room-lifecycle-ports";
import { backroomsFixture } from "./backrooms-host.fixture";

const all: ReturnType<typeof backroomsFixture>[] = [];
const fixture = () => { const f = backroomsFixture(); all.push(f); return f; };
afterEach(() => { vi.restoreAllMocks(); for (const f of all.splice(0)) f.close(); });

function commands(f: ReturnType<typeof fixture>, room = f.createRoom()) {
  const read = { action: "lifecycle", room_id: room.room_id } as const;
  const off = { action: "power-off", room_id: room.room_id, expected_revision: room.revision, key: "shutdown" } as const;
  const request = (input: Parameters<typeof roomLifecycleRequest>[4],
    fresh = async () => {},
    fence: Parameters<typeof roomLifecycleRequest>[6] = async (commit) => commit(),
    strategies?: RoomLifecycleStrategyPort) => roomLifecycleRequest(f.sql, f.workspace, f.rooms, f.session, input, fresh, fence, strategies);
  return { room, read, off, request };
}

describe("portable native room lifecycle", () => {
  it("keeps reads observational, including missing lifecycle schema", async () => {
    const f = fixture(), { room, read, request } = commands(f);
    const before = rows(f.sql, "SELECT total_changes()");
    expect(await request(read)).toMatchObject({ room_id: room.room_id, state: "running", revision: 1,
      power_generation: 1, lease_generation: 1, wake_eligible: true });
    expect(rows(f.sql, "SELECT total_changes()")).toEqual(before);
    expect(rows(f.sql, "SELECT name FROM sqlite_master WHERE name='room_lifecycle'")).toEqual([]);
    await expect(request({ ...read, room_id: "unknown" })).rejects.toThrow("ROOM_NOT_OWNER");
    expect(rows(f.sql, "SELECT total_changes()")).toEqual(before);
  });

  it("requires current ownership before returning an exact previous receipt", async () => {
    const f = fixture(), { room, read, off, request } = commands(f);
    await request(off);
    f.sql.exec("UPDATE room_workspaces SET owner='different_owner' WHERE room_id=?", room.room_id);
    await expect(request(off)).rejects.toThrow("ROOM_NOT_OWNER");
    await expect(request(read)).rejects.toThrow("ROOM_NOT_OWNER");
  });

  it.each(["public", "canonical", "seeded", "owner-mismatch"])("rejects %s room authority", async (kind) => {
    const f = fixture(), c = commands(f), room = f.rooms.get(c.room.room_id);
    if (kind === "public") room.visibility = "public";
    if (kind === "canonical") Object.assign(room, { is_canonical_platform_room: true });
    if (kind === "owner-mismatch") room.owner_id = "different_owner";
    f.rooms.put(room);
    if (kind === "seeded") {
      f.sql.exec("CREATE TABLE platform_room_seed_identities(room_id TEXT)");
      f.sql.exec("INSERT INTO platform_room_seed_identities VALUES(?)", room.room_id);
    }
    const before = f.counts();
    await expect(c.request(c.off)).rejects.toThrow(kind === "owner-mismatch" ? "ROOM_NOT_OWNER" : "ROOM_PUBLIC_LIFECYCLE_FORBIDDEN");
    expect(f.counts()).toEqual(before);
  });

  it("checks revision before invalidating wake destinations and rejects browser principals", async () => {
    const f = fixture(), { off, request } = commands(f), fence = vi.fn(async (commit: () => Promise<unknown>) => commit());
    await expect(request({ ...off, expected_revision: 99 }, async () => {}, fence as never)).rejects.toThrow("ROOM_VERSION_CONFLICT");
    expect(fence).not.toHaveBeenCalled();
    expect(roomLifecycleCommand.safeParse({ ...off, owner_id: f.scope.owner_id }).success).toBe(false);
    expect(power(f.sql, off.room_id)).toBeUndefined();
  });

  it("serializes duplicate transitions across a real asynchronous invalidation", async () => {
    const f = fixture(), { off, request } = commands(f);
    let release!: () => void, entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const hold = new Promise<void>((resolve) => { release = resolve; });
    let invalidations = 0;
    const fence: Parameters<typeof roomLifecycleRequest>[6] = async (commit) => {
      invalidations++; entered(); await hold; return commit();
    };
    const first = request(off, async () => {}, fence);
    await ready;
    const second = request(off, async () => {}, fence);
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b); expect(invalidations).toBe(1);
    expect(f.rooms.get(off.room_id).revision).toBe(2);
    expect(f.effects).toEqual({ provider_calls: 0, spend_micro_usd: 0, dispatches: 0 });
  });

  it("refreshes authority after wake invalidation and refuses revoked commit", async () => {
    const f = fixture(), { off, request } = commands(f);
    await expect(request(off, async () => {}, async (commit) => { f.revoke(); return commit(); })).rejects.toThrow("SESSION_REVOKED");
    expect(f.rooms.get(off.room_id).revision).toBe(1);
    expect(power(f.sql, off.room_id)).toBeUndefined();
    expect(f.counts().commands).toBe(0);
  });

  it("checks the local session again at transaction exit", () => {
    const f = fixture(), { off } = commands(f);
    const patch = f.rooms.patch;
    f.rooms.patch = (...args) => { const value = patch(...args); f.setTime(f.session.expires_at_ms); return value; };
    expect(() => roomLifecyclePhase(f.sql, f.workspace, f.rooms, f.session, off, true)).toThrow("SESSION_EXPIRED");
    expect(f.rooms.get(off.room_id).revision).toBe(1);
    expect(power(f.sql, off.room_id)).toBeUndefined();
    expect(f.counts().commands).toBe(0);
  });

  it("rolls back the transient state, room revision and receipt on a storage failure", async () => {
    const f = fixture(), { off, request } = commands(f);
    f.rooms.patch = () => { throw Error("storage unavailable"); };
    await expect(request(off)).rejects.toThrow("storage unavailable");
    expect(power(f.sql, off.room_id)).toBeUndefined();
    expect(f.rooms.get(off.room_id).revision).toBe(1);
    expect(f.counts().commands).toBe(0);
  });

  it("retires run leases across off/restart without rewriting policies or paid originals", async () => {
    const f = fixture(), { room, off, request } = commands(f);
    const runHost = new LifecycleWorkspaceStore(f.sql, f.workspace);
    const policy: RoomRunPolicy = { room_id: room.room_id, workflow_id: null, budget_cap_micro_usd: "17",
      execution_mode: "injected_test", allowed_tools: ["room.context"] };
    runHost.setRoomRunPolicy("old_run", policy);
    runHost.assertRoomExecution("old_run");
    expect(await request(off)).toMatchObject({ state: "off", lease_generation: 2, power_generation: 1 });
    expect(() => runHost.assertRoomExecution("old_run")).toThrow("ROOM_POWERED_OFF");
    expect(runHost.admittedRuns()).toEqual([]);
    expect(await request({ action: "restart", room_id: room.room_id, expected_revision: 2, key: "restart" }))
      .toMatchObject({ state: "running", lease_generation: 3, power_generation: 2 });
    expect(() => runHost.assertRoomExecution("old_run")).toThrow("ROOM_LEASE_STALE");
    expect(() => runHost.setRoomRunPolicy("old_run", policy)).toThrow("ROOM_LEASE_STALE");
    runHost.setRoomRunPolicy("fresh_run", policy);
    expect(() => runHost.assertRoomExecution("fresh_run")).not.toThrow();
    expect(runHost.admittedRuns()).toEqual([{ run_id: "fresh_run" }]);
    expect(runHost.roomRunPolicy("old_run")).toEqual(policy);
    expect(roomLeaseCurrent(f.sql, room.room_id, 1)).toBe(false);
    expect(requireRoomCapacity(f.sql, room.room_id, 3)).toBe(3);
  });

  it("requires a strategy store when an installation has independent scheduled trading work", async () => {
    const f = fixture(), { off, request } = commands(f);
    f.sql.exec("CREATE TABLE trading_autonomous_runs(id TEXT PRIMARY KEY,body TEXT)");
    await expect(request(off)).rejects.toThrow("ROOM_STRATEGY_STORE_REQUIRED");
    expect(power(f.sql, off.room_id)).toBeUndefined();
    expect(f.counts().commands).toBe(0);
  });

  it("pauses strategy authority and preserves the exact pending original and unrelated fields", async () => {
    const f = fixture(), { off, request } = commands(f);
    f.sql.exec("CREATE TABLE trading_autonomous_runs(id TEXT PRIMARY KEY,body TEXT)");
    const original = { run_id: "strategy", ...f.scope, room_id: off.room_id, revision: 7, epoch: 4,
      status: "running", after_original: "running", authorization_hash: hash("prior"),
      pending: { settle_due_ms: 1400, paid_request_hash: hash("paid request") }, reason: null,
      next_due_ms: 1200, retained_original: { hold: "41", response_hash: hash("original response") } };
    f.sql.exec("INSERT INTO trading_autonomous_runs VALUES(?,?)", original.run_id, JSON.stringify(original));
    const strategy: RoomLifecycleStrategyPort = {
      assertSqlAuthority(sql, scope) { expect(sql).toBe(f.sql); expect(scope).toEqual(f.scope); },
      list: () => rows<{ body: string }>(f.sql, "SELECT body FROM trading_autonomous_runs").map((r) => JSON.parse(r.body)),
      save(run: LifecycleStrategyRun, revision: number) {
        expect(revision).toBe(7); f.sql.exec("UPDATE trading_autonomous_runs SET body=? WHERE id=?", JSON.stringify(run), run.run_id);
      },
    };
    await request(off, async () => {}, async (commit) => commit(), strategy);
    const saved = JSON.parse(rows<{ body: string }>(f.sql, "SELECT body FROM trading_autonomous_runs")[0].body);
    expect(saved).toMatchObject({ status: "awaiting_original", after_original: "paused", revision: 8,
      epoch: 5, next_due_ms: 1400, reason: "ROOM_LIFECYCLE_PAUSED" });
    expect(saved.pending).toEqual(original.pending);
    expect(saved.retained_original).toEqual(original.retained_original);
    expect(saved.authorization_hash).not.toBe(original.authorization_hash);
  });
});
