import { realpathSync } from "node:fs";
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
export function projectBullCatalogue(rooms, nativeTargets) {
  return {
    version: 1,
    rooms: rooms
      .map((room) => {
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
    native_targets: [...nativeTargets]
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
  if (typeof import.meta.main === 'boolean') return import.meta.main;
  if (!entryArg || process.execArgv.some(arg => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  const self = fileURLToPath(import.meta.url), entry = resolve(entryArg);
  try { return realpathSync(self) === realpathSync(entry); } catch { return self === entry; }
}

if (isCliEntry(process.argv[1])) await main(process.argv.slice(2));
