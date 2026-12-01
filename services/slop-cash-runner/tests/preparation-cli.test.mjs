import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, writeFile, mkdtemp, chmod, readdir, rm, symlink, lstat, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRepositoryAcquisitionService } from "../src/acquisition.ts";
import { canonicalRepositoryData as canonical } from "../src/contracts.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import { fixture } from "./supervisor-fixture.mjs";

const cli = fileURLToPath(new URL("../src/preparation-cli.ts", import.meta.url));
let stateDirectory, destinationParent, manifestPath, filesPath;

async function removePrivateTree(path) {
  if ((await lstat(path)).isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true }))
      if (entry.isDirectory()) await removePrivateTree(join(path, entry.name));
  }
  await rm(path, { recursive: true, force: true });
}

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

before(async () => {
  assert(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH && process.env.SLOP_CASH_SOURCE_TREE_PATH,
    "Pinned real-source prerequisites are required for the CLI test.");
  const trustedHome = await realpath(homedir());
  stateDirectory = await mkdtemp(join(trustedHome, "slop-cli-state-"));
  destinationParent = await mkdtemp(join(trustedHome, "slop-cli-output-"));
  await chmod(stateDirectory, 0o700);
  await chmod(destinationParent, 0o700);
  const archive = await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH);
  const tree = JSON.parse(await readFile(process.env.SLOP_CASH_SOURCE_TREE_PATH, "utf8"));
  const service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => ({ archive, tree, transport: "controlled_exact_archive" }),
  });
  try {
    const { manifest } = await fixture();
    const request = { ...manifest.source.request, service_identity: service.identity };
    const receipt = await service.acquire(request, new AbortController().signal);
    manifest.source = { request, receipt };
    manifest.execution.command = ["scripts/validate.sh"];
    manifest.manifest_hash = await runnerHash(runnerManifestBody(manifest));
    manifestPath = join(stateDirectory, "manifest.json");
    filesPath = join(stateDirectory, receipt.source.files_manifest_sha256 + ".files.json");
    await writeFile(manifestPath, canonical(manifest), { mode: 0o600 });
  } finally {
    service.close();
  }
});

after(async () => {
  if (stateDirectory) await removePrivateTree(stateDirectory);
  if (destinationParent) await removePrivateTree(destinationParent);
});

test("CLI consumes actual retained files and emits a bound blocked report with a private source copy", async () => {
  const result = await run([manifestPath, process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH, filesPath, destinationParent]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  const report = JSON.parse(result.stdout);
  assert.equal(report.schema_version, "spawn.slop-cash.source-preparation-report.v1");
  assert.equal(report.plan.state, "source_prepared_blocked");
  assert.equal(report.plan.execution_admitted, false);
  assert.equal(report.plan.repository_commands_executed, false);
  assert.equal(report.plan.native_compute_authorization, null);
  assert.equal(report.plan.billing_authority, null);
  assert.equal(report.plan.offline_complete, false);
  assert.equal(report.materialization.manifest_hash, report.plan.manifest_hash);
  assert.equal(report.materialization.receipt_hash, report.plan.source.receipt_hash);
  assert.equal(report.materialization.file_count, 10717);
  assert.equal(report.materialization.directory_count, 593);
  assert.equal(report.materialization.source_bytes, 132648075);
  assert.equal(report.materialization.execution_admitted, false);
  assert(!("verified_source" in report.materialization));
  assert.equal(await readFile(join(report.materialization.directory, "lean-toolchain"), "utf8"),
    "leanprover/lean4:v4.35.0\n");
  assert.equal((await lstat(report.materialization.directory)).mode & 0o777, 0o500);
  const { plan_hash, ...body } = report.plan;
  assert.equal(plan_hash, await runnerHash(body));
});

test("CLI rejects oversized, linked and corrupt inputs before creating another source copy", async () => {
  const beforeEntries = await readdir(destinationParent);
  const tooLarge = join(stateDirectory, "oversized.json");
  await writeFile(tooLarge, Buffer.alloc(128 * 1024 + 1));
  const linked = join(stateDirectory, "linked.json");
  await symlink(manifestPath, linked);
  const corrupt = join(stateDirectory, "corrupt.tar.gz");
  await writeFile(corrupt, "invalid archive");
  for (const [manifestInput, archiveInput, expected] of [
    [tooLarge, process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH, "SLOP_CASH_PREPARATION_INPUT_LIMIT"],
    [linked, process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH, "ELOOP"],
    [manifestPath, corrupt, "SLOP_CASH_SOURCE_ARCHIVE_HASH"],
  ]) {
    const result = await run([manifestInput, archiveInput, filesPath, destinationParent]);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error, expected);
    assert.deepEqual(await readdir(destinationParent), beforeEntries);
  }
});
