import { resolve } from "node:path";
import { createRepositoryAcquisitionService } from "./acquisition.ts";
import { listenRepositoryAcquisitionHttp } from "./http.ts";

// Explicit local startup only. No production listener or Worker binding is
// configured by importing the source service or by a public Workspace request.
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--state-directory" || !args[1])
  throw new Error(
    "Usage: node src/server.mjs --state-directory ABSOLUTE_STATE_DIRECTORY",
  );
const service = await createRepositoryAcquisitionService({
  stateDirectory: resolve(args[1]),
});
const http = await listenRepositoryAcquisitionHttp(service);
process.stdout.write(
  JSON.stringify({
    protocol: service.identity.protocol,
    origin: http.origin,
    identity: service.identity,
    repository_commands_executed: false,
    native_compute_authorization: null,
  }) + "\n",
);
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await http.close();
  service.close();
}
process.once("SIGTERM", () => {
  void close().catch((error) => {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  });
});
process.once("SIGINT", () => {
  void close().catch((error) => {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  });
});
