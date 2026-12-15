import { z } from "zod";
import { privateBayEligibility, privateBayLayout, privateBaySlots } from "../../../src/features/backrooms/privateBaySlots";
import { assert, noSecrets, rows, type SqlLike } from "../common";

export const privateBayPath = /^\/api\/v1\/world\/private-bays$/;
const intent = z.strictObject({
  action: z.enum(["mount", "remove"]),
  room_id: z.string().regex(/^room_[a-f0-9]{32}$/),
  expected_revision: z.int().positive(),
  expected_generation: z.int().nonnegative(),
  layout: z.literal(privateBayLayout),
  eligibility: z.literal(privateBayEligibility),
});
export const privateBayCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("bay-list") }),
  z.strictObject({
    action: z.literal("bay-change"),
    key: z.string().regex(/^[\x21-\x7e]{1,160}$/).refine(noSecrets),
    body: intent,
  }),
]);
export type PrivateBayCommand = z.infer<typeof privateBayCommand>;

export function privateBayInput(method: string, key: string, body: unknown): PrivateBayCommand {
  assert(method === "GET" || method === "POST", "METHOD_NOT_ALLOWED", 405);
  if (method === "GET") return { action: "bay-list" };
  if (body && typeof body === "object" && "layout" in body)
    assert(body.layout === privateBayLayout && "eligibility" in body && body.eligibility === privateBayEligibility,
      "PRIVATE_BAY_VERSION_CHANGED", 409);
  const parsed = privateBayCommand.safeParse({ action: "bay-change", key, body });
  assert(parsed.success, "INVALID_PRIVATE_BAY_REQUEST", 422);
  return parsed.data;
}

export interface BayRoom {
  room_id: string;
  name: string;
  revision: number;
  campus: string;
  manifest: string;
  lease: number;
}
export interface BayAuthority {
  owner_id: string;
  project_id: string;
  rooms: BayRoom[];
  command(route: string, key: string, input: unknown, write: () => void): void;
}

type Binding = Omit<BayRoom, "name"> & { layout: string; generation: number; slot: string | null };

function snapshot(sql: SqlLike, scope: BayAuthority) {
  const existing = rows(sql, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_bay_mounts'");
  const records = existing.length
    ? rows<Binding>(sql, `SELECT room_id, revision, generation, campus, manifest, lease, layout, slot
      FROM private_bay_mounts WHERE owner=? AND project=?`, scope.owner_id, scope.project_id)
    : [];
  const bindings = new Map(records.map(record => [record.room_id, record]));
  assert(bindings.size === records.length &&
    records.every(record => Number.isSafeInteger(record.generation) && record.generation >= 0),
    "PRIVATE_BAY_CORRUPT", 500);
  const current = new Map<string, string>();
  const stale: string[] = [];
  const rooms = new Map(scope.rooms.map(room => [room.room_id, room]));
  for (const row of records) {
    if (row.slot === null) continue;
    const room = rooms.get(row.room_id);
    if (room && row.revision === room.revision && row.campus === room.campus &&
        row.manifest === room.manifest && row.lease === room.lease &&
        row.layout === privateBayLayout && privateBaySlots(room.campus).includes(row.slot)) {
      current.set(room.room_id, row.slot);
    } else stale.push(row.room_id);
  }
  const occupied = new Set(current.values());
  assert(occupied.size === current.size, "PRIVATE_BAY_CORRUPT", 500);
  const available = (campus: string) => privateBaySlots(campus).find(slot => !occupied.has(slot));
  const generation = (id: string) => bindings.get(id)?.generation ?? 0;
  return { current, stale, available, generation };
}

function change(sql: SqlLike, scope: BayAuthority, room: BayRoom, body: z.infer<typeof intent>) {
  const state = snapshot(sql, scope);
  const current = state.current.get(room.room_id);
  const generation = state.generation(room.room_id);
  assert(room.revision === body.expected_revision && generation === body.expected_generation, "PRIVATE_BAY_STALE", 409);
  if ((body.action === "mount") === Boolean(current)) return;
  const slot = body.action === "mount" ? state.available(room.campus) : null;
  assert(slot !== undefined, "PRIVATE_BAY_FULL", 409);
  assert(Number.isSafeInteger(generation + 1), "PRIVATE_BAY_GENERATION_EXHAUSTED", 409);
  sql.exec(`CREATE TABLE IF NOT EXISTS private_bay_mounts (
    owner TEXT NOT NULL, project TEXT NOT NULL, room_id TEXT NOT NULL,
    revision INTEGER NOT NULL, generation INTEGER NOT NULL, campus TEXT NOT NULL,
    manifest TEXT NOT NULL, lease INTEGER NOT NULL, layout TEXT NOT NULL, slot TEXT,
    PRIMARY KEY(owner,project,room_id), UNIQUE(owner,project,slot))`);
  for (const id of state.stale) {
    sql.exec("UPDATE private_bay_mounts SET slot=NULL WHERE owner=? AND project=? AND room_id=?",
      scope.owner_id, scope.project_id, id);
  }
  sql.exec(`INSERT INTO private_bay_mounts(owner,project,room_id,revision,generation,campus,manifest,lease,layout,slot)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(owner,project,room_id) DO UPDATE SET revision=excluded.revision,generation=excluded.generation,
      campus=excluded.campus,manifest=excluded.manifest,lease=excluded.lease,layout=excluded.layout,slot=excluded.slot`,
    scope.owner_id, scope.project_id, room.room_id, room.revision, generation + 1, room.campus, room.manifest,
    room.lease, privateBayLayout, slot);
}

// Workspace calls this synchronously under its live session fence. A command
// receipt acknowledges the write, never permission to redisplay an old slot.
export function privateBayRequest(sql: SqlLike, scope: BayAuthority, command: PrivateBayCommand) {
  if (command.action === "bay-change") {
    const { key, body } = command;
    const room = scope.rooms.find(r => r.room_id === body.room_id);
    assert(room && privateBaySlots(room.campus).length, "PRIVATE_BAY_UNAVAILABLE", 404);
    scope.command("private-bay-v1/" + room.room_id, key, body, () => change(sql, scope, room, body));
  }
  const state = snapshot(sql, scope);
  return {
    layout: privateBayLayout,
    eligibility: privateBayEligibility,
    owner_id: scope.owner_id,
    project_id: scope.project_id,
    rooms: scope.rooms.map(({ room_id, name, revision, campus }) => {
      const slot = state.current.get(room_id);
      const item = { room_id, name, revision, campus, generation: state.generation(room_id) };
      return slot ? { ...item, state: "mounted" as const, slot }
        : { ...item, state: state.available(campus) ? "available" as const : "full" as const };
    }),
  };
}
