import { readFile } from "node:fs/promises";
import { openSupervisorHost } from "../src/supervisor-host.ts";

const config = JSON.parse(await readFile(process.argv[2], "utf8"));
const host = openSupervisorHost({
  stateDirectory: config.directory,
  hostIdentityHash: config.host,
  installedQualification: config.qualification,
  allowInjectedTest: true,
  authorize: async () => {},
  freshEnabled: () => true,
  now: () => 1000,
  executor: {
    prepare: async () => null,
    start: async (original) => {
      process.stdout.write(JSON.stringify({ runtime_id: original.runtime_id }) + "\n");
      return new Promise(() => {});
    },
    inspect: async () => null,
    cancel: async () => null,
  },
});
setInterval(() => {}, 1000);
await host.submit(config.manifest, {
  archive: await readFile(config.archive),
  files_manifest: await readFile(config.inventory),
}, config.qualification, new AbortController().signal);
