import { constants } from "node:fs";
import { open } from "node:fs/promises";
import {
  REPOSITORY_SOURCE_PROFILE,
  canonicalRepositoryData,
} from "./contracts.ts";
import { parseRunnerJobManifest, RunnerError, runnerAssert } from "./runner-contracts.ts";
import { verifyPreparedSource, materializeVerifiedSource } from "./source-materializer.ts";
import { buildExecutionPreparationPlanFromVerified } from "./execution-preparation.ts";

const usage = "Usage: npm run prepare-source -- MANIFEST.json ARCHIVE.tar.gz FILES.json PRIVATE_PARENT\n";

async function readBoundedFile(path: string, maximum: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    runnerAssert(stat.isFile() && stat.size > 0 && stat.size <= maximum,
      "SLOP_CASH_PREPARATION_INPUT_LIMIT");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      runnerAssert(bytesRead > 0, "SLOP_CASH_PREPARATION_INPUT_CHANGED");
      offset += bytesRead;
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, offset);
    runnerAssert(extra.bytesRead === 0, "SLOP_CASH_PREPARATION_INPUT_CHANGED");
    signal.throwIfAborted();
    return bytes;
  } finally {
    await handle.close();
  }
}

async function main(args: string[], signal: AbortSignal) {
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
    return;
  }
  runnerAssert(args.length === 4 && args.every((arg) => arg.length > 0),
    "SLOP_CASH_PREPARATION_ARGUMENTS");
  const [manifestPath, archivePath, filesPath, destinationParent] = args;
  const manifestBytes = await readBoundedFile(manifestPath, 128 * 1024, signal);
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  } catch {
    throw new RunnerError("SLOP_CASH_PREPARATION_INPUT_INVALID");
  }
  const manifest = parseRunnerJobManifest(rawManifest);
  const limits = REPOSITORY_SOURCE_PROFILE.acquisition_limits;
  const source = {
    archive: await readBoundedFile(archivePath, limits.compressed_bytes, signal),
    files_manifest: await readBoundedFile(filesPath, limits.metadata_bytes, signal),
  };
  const verifiedSource = verifyPreparedSource(manifest, source);
  signal.throwIfAborted();
  const plan = await buildExecutionPreparationPlanFromVerified({ manifest, verifiedSource });
  const materialized = await materializeVerifiedSource({ verifiedSource, destinationParent, signal });
  const { verified_source: _verifiedSource, ...materialization } = materialized;
  process.stdout.write(canonicalRepositoryData({
    schema_version: "spawn.slop-cash.source-preparation-report.v1",
    materialization,
    plan,
  }) + "\n");
}

const controller = new AbortController();
const interrupt = () => controller.abort(new RunnerError("SLOP_CASH_PREPARATION_INTERRUPTED"));
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  await main(process.argv.slice(2), controller.signal);
} catch (error) {
  const code = error !== null && typeof error === "object" && "code" in error &&
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)
    ? error.code : "SLOP_CASH_PREPARATION_FAILED";
  process.stderr.write(JSON.stringify({ error: code }) + "\n");
  if (code === "SLOP_CASH_PREPARATION_ARGUMENTS") process.stderr.write(usage);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
