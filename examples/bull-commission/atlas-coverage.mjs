import { realpathSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { hash } from "./plan.mjs";
const coverageModule = new URL(
  "../../protocol/spawn-backend/src/external-work/bull-room-coverage.ts",
  import.meta.url,
);
const protocolHook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === coverageModule.href && specifier === "../common")
      return next("../common.ts", context);
    return next(specifier, context);
  },
});
let assessBullRoomCoverage;
try {
  ({ assessBullRoomCoverage } = await import(coverageModule.href));
} finally {
  protocolHook.deregister();
}

const snapshot = new URL(
  "../../backrooms/catalogue/bull-atlas.v1.json",
  import.meta.url,
);

/** Export only fields shown in the public atlas. A runtime workspace, room roster,
 * operator grant, private artifact or wallet is never an input to this projection. */
export function projectBullCatalogue(roomsInput, nativeTargets) {
  // Materialize once, like nativeTargets below: a one-shot iterable (e.g. a
  // generator) must feed both the duplicate-id validation and the
  // projection, or validation would exhaust it and the projection would
  // fail on rooms.map instead of emitting the catalogue.
  const rooms = [...roomsInput];
  // Room, stage and native-target ids key the projected catalogue (the
  // acceptance register requires their union to be unique), and an exchange
  // must name one of them. Duplicate residents already throw below; hold the
  // other identities to the same rule instead of emitting an ambiguous atlas.
  const roomIds = new Set();
  for (const room of rooms) {
    if (roomIds.has(room.id)) throw new Error(`Duplicate room ${room.id}`);
    roomIds.add(room.id);
  }
  // Materialize once: a one-shot iterable (e.g. a generator) must feed both
  // validation and projection, or validation would exhaust it and the
  // projection would silently emit an empty native_targets list.
  const targets = [...nativeTargets];
  const targetIds = new Set();
  for (const [id] of targets) {
    if (targetIds.has(id) || roomIds.has(id))
      throw new Error(`Duplicate native target ${id}`);
    targetIds.add(id);
  }
  return {
    version: 1,
    rooms: rooms
      .map((room) => {
        const stageIds = new Set();
        for (const step of room.workflow) {
          if (stageIds.has(step.id))
            throw new Error(`Duplicate stage ${step.id} in room ${room.id}`);
          stageIds.add(step.id);
        }
        // The coverage schema keys a room's exchanges by target, so two
        // edges to one target are one identity twice: refuse them here
        // instead of emitting an atlas assessBullRoomCoverage then rejects
        // with a generic duplicate-identity error.
        const exchangeTargets = new Set();
        for (const edge of room.exchanges) {
          if (exchangeTargets.has(edge.target))
            throw new Error(`Duplicate exchange target ${edge.target} in room ${room.id}`);
          exchangeTargets.add(edge.target);
          if (!roomIds.has(edge.target) && !targetIds.has(edge.target))
            throw new Error(`Unknown exchange target ${edge.target} in room ${room.id}`);
        }
        const roles = new Map();
        for (const role of room.residents) {
          if (roles.has(role.id))
            throw new Error(`Duplicate resident ${role.id} in room ${room.id}`);
          roles.set(role.id, role.kind);
        }
        return {
          id: room.id,
          definition_hash: hash(room),
          input: room.brief,
          deliverable: room.output,
          acceptance: room.acceptance,
          stages: room.workflow.map((step) => {
            if (!roles.has(step.roleId))
              throw new Error(
                `Unknown resident ${step.roleId} for stage ${step.id} in room ${room.id}`,
              );
            return {
            id: step.id,
            contributor: roles.get(step.roleId),
            evidence: step.manualEvidence ?? "text",
            };
          }),
          exchanges: room.exchanges.map((edge) => ({
            target: edge.target,
            request: edge.description,
          })),
        };
      })
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    native_targets: targets
      .map(([id, room_id]) => ({ id, room_id }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  };
}

async function main(args) {
  if (args.length === 0) {
    const report = await assessBullRoomCoverage(
      JSON.parse(await readFile(snapshot, "utf8")),
    );
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }
  if (args.length !== 3 || args[0] !== "--export")
    throw new Error(
      "Usage: atlas-coverage.mjs [--export <discovery/catalog.ts> <output.json>]",
    );
  // The export writes args[2] unconditionally; naming the input catalogue
  // (directly, through a symlink alias, or through a hard link sharing its
  // inode) would destroy the source it just projected, after a
  // successful-looking run. A hard link has a different real path, so
  // compare device+inode when both paths exist.
  const samePath = (a, b) => {
    try {
      const left = statSync(a), right = statSync(b);
      if (left.dev === right.dev && left.ino === right.ino) return true;
    } catch { /* output may not exist yet; fall through to path checks */ }
    try { return realpathSync(a) === realpathSync(b); }
    catch { return resolve(a) === resolve(b); }
  };
  if (samePath(args[1], args[2]))
    throw new Error('Export output must not overwrite the input catalogue');
  const catalogue = pathToFileURL(resolve(args[1]));
  const root = new URL("./", catalogue);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (
        context.parentURL?.startsWith(root.href) &&
        /^\.\/definitions\/[\w-]+$/.test(specifier)
      )
        return next(specifier + ".ts", context);
      return next(specifier, context);
    },
  });
  let input;
  try {
    input = await import(catalogue.href);
  } finally {
    hook.deregister();
  }
  const projection = projectBullCatalogue(
    input.discoveryRooms,
    input.nativeExchangeTargets,
  );
  await assessBullRoomCoverage(projection);
  const records = projection.rooms
    .map((item) => "    " + JSON.stringify(item))
    .join(",\n");
  await writeFile(
    args[2],
    '{\n  "version": 1,\n  "rooms": [\n' +
      records +
      '\n  ],\n  "native_targets": ' +
      JSON.stringify(projection.native_targets) +
      "\n}\n",
  );
}
// Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed,
// so a lexical comparison skipped main() for a linked script or directory: the
// command printed nothing and exited 0, which reads as an empty register.
function isCliEntry(entryArg) {
  if (!entryArg) return false;
  const self = fileURLToPath(import.meta.url);
  const entry = resolve(entryArg);
  try {
    return realpathSync(self) === realpathSync(entry);
  } catch {
    return self === entry;
  }
}

if (isCliEntry(process.argv[1])) await main(process.argv.slice(2));
