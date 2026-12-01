import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRepositoryAcquisitionService } from "../src/acquisition.ts";
import { REPOSITORY_SOURCE_PROFILE } from "../src/contracts.ts";

// Controlled service fault: kill this real process after actual partial disk
// output, before atomic publication. No repository source is executed.
const [directory, archivePath, treePath] = process.argv.slice(2);
const archive = await readFile(archivePath),
  tree = JSON.parse(await readFile(treePath, "utf8"));
const probe = await open(join(directory, "prototype-probe"), "w");
const prototype = Object.getPrototypeOf(probe),
  writeFile = prototype.writeFile;
await probe.close();
prototype.writeFile = async function (bytes, ...options) {
  if (bytes instanceof Uint8Array && bytes.byteLength === archive.byteLength) {
    await writeFile.call(this, bytes.subarray(0, 4096));
    await this.sync();
    process.kill(process.pid, "SIGKILL");
    await new Promise(() => {});
  }
  return writeFile.call(this, bytes, ...options);
};
const service = await createRepositoryAcquisitionService({
  stateDirectory: directory,
  loadSource: async () => ({
    tree,
    archive,
    transport: "controlled_exact_archive",
  }),
});
await service.acquire(
  {
    schema_version: "spawn.slop-cash.repository-acquisition-request.v1",
    preparation_id: "slop_preparation_" + "7".repeat(32),
    request_hash: "sha256:" + "b".repeat(64),
    service_identity: service.identity,
    repository: { ...REPOSITORY_SOURCE_PROFILE.repository },
  },
  AbortSignal.timeout(30_000),
);
throw new Error("Expected partial-write crash did not occur");
