import { spawnSync } from "node:child_process";
import { readFile, writeFile, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { createRepositoryAcquisitionService } from "../src/acquisition.ts";
import { canonicalRepositoryData as canonical } from "../src/contracts.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import { fixture } from "./supervisor-fixture.mjs";

export async function dependencyFixture() {
  const archivePath = process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH;
  const treePath = process.env.SLOP_CASH_SOURCE_TREE_PATH;
  const objectsPath = process.env.SLOP_CASH_DEPENDENCY_OBJECTS_PATH;
  const historyPath = process.env.SLOP_CASH_HISTORICAL_INPUT_PATH;
  if (![archivePath, treePath, objectsPath, historyPath].every(Boolean)) throw Error("The real root archive, tree, historical input and dependency objects are required.");
  const base = await mkdtemp(join(await realpath(homedir()), "slop-dependency-git-"));
  const state = join(base, "state");
  const destination = join(base, "output");
  await mkdir(state, { mode: 0o700 });
  await mkdir(destination, { mode: 0o700 });
  const directory = join(base, "objects"), history = join(base, "history");
  for (const [from, to] of [[objectsPath, directory], [historyPath, history]]) {
    const command = spawnSync("/usr/bin/cp", ["-a", "--", from, to]);
    if (command.status !== 0) throw Error(command.stderr.toString());
  }
  const archive = await readFile(archivePath), tree = JSON.parse(await readFile(treePath));
  const service = await createRepositoryAcquisitionService({ stateDirectory: state, loadSource: async () => ({ archive, tree, transport: "controlled_exact_archive" }) });
  try {
    const { manifest } = await fixture();
    const request = { ...manifest.source.request, service_identity: service.identity };
    const receipt = await service.acquire(request, new AbortController().signal);
    manifest.source = { request, receipt };
    manifest.manifest_hash = await runnerHash(runnerManifestBody(manifest));
    const manifestPath = join(state, "manifest.json");
    await writeFile(manifestPath, canonical(manifest), { mode: 0o600 });
    return { base, destination, manifestPath, archivePath, filesPath: join(state, receipt.source.files_manifest_sha256 + ".files.json"), history, directory };
  } finally { service.close(); }
}
