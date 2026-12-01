import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import { RunnerError, runnerAssert } from "./runner-contracts.ts";
import {
  DEPENDENCY_BUNDLE_LIMITS, snapshotDependencyBundle, verifyInstalledDependencyBundle,
  type DependencyBundleSpecification, type InstalledDependencyBundleReference,
} from "./dependency-bundle.ts";
import type { RunnerJobManifest } from "./runner-contracts.ts";

const usage = [
  "Usage:",
  "  node src/dependency-bundle-cli.ts snapshot SPECIFICATION.json STAGED_ROOT PRIVATE_PARENT",
  "  node src/dependency-bundle-cli.ts verify JOB.json EXPECTED.json BUNDLE_ROOT MANIFEST.json",
  "",
].join("\n");
async function readBounded(path: string, maximum: number, signal: AbortSignal): Promise<Uint8Array> {
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat();
    runnerAssert(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= maximum,
      "SLOP_CASH_BUNDLE_INPUT_LIMIT");
    const bytes = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      runnerAssert(bytesRead > 0, "SLOP_CASH_BUNDLE_INPUT_CHANGED");
      offset += bytesRead;
    }
    const extra = await file.read(Buffer.alloc(1), 0, 1, offset);
    const after = await file.stat();
    runnerAssert(extra.bytesRead === 0 && before.size === after.size && before.mode === after.mode &&
      before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs,
    "SLOP_CASH_BUNDLE_INPUT_CHANGED");
    signal.throwIfAborted();
    return bytes;
  } finally { await file.close(); }
}
function json(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new RunnerError("SLOP_CASH_BUNDLE_INPUT_INVALID"); }
}
async function main(args: string[], signal: AbortSignal): Promise<void> {
  if (args.length === 1 && args[0] === "--help") { process.stdout.write(usage); return; }
  runnerAssert(args.every((arg) => arg.length > 0) &&
    (args[0] === "snapshot" && args.length === 4 || args[0] === "verify" && args.length === 5),
  "SLOP_CASH_BUNDLE_ARGUMENTS");
  if (args[0] === "snapshot") {
    const specification = json(await readBounded(args[1], 128 * 1024, signal)) as DependencyBundleSpecification;
    const result = await snapshotDependencyBundle({ specification, sourceRoot: args[2], destinationParent: args[3], signal });
    process.stdout.write(canonical({
      schema_version: "spawn.slop-cash.dependency-bundle-snapshot-report.v1",
      directory: result.directory, bundle_root: result.bundle_root,
      manifest_path: result.manifest_path, manifest_hash: result.manifest_hash,
      bindings: result.manifest.bindings, totals: result.manifest.totals,
      execution_admitted: false, offline_qualification: "required",
    }) + "\n");
    return;
  }
  const manifest = json(await readBounded(args[1], 128 * 1024, signal)) as RunnerJobManifest;
  const expected = json(await readBounded(args[2], 128 * 1024, signal)) as InstalledDependencyBundleReference;
  const verified = await verifyInstalledDependencyBundle({ manifest, expected, bundleRoot: args[3],
    manifestBytes: await readBounded(args[4], DEPENDENCY_BUNDLE_LIMITS.metadata_bytes, signal), signal });
  try {
    process.stdout.write(canonical({
      schema_version: "spawn.slop-cash.dependency-bundle-verification-report.v1",
      bundle_root: verified.bundle_root, manifest_hash: verified.manifest_hash,
      bindings: verified.manifest.bindings, totals: verified.manifest.totals,
      execution_admitted: false, offline_qualification: "required",
    }) + "\n");
  } finally { await verified.close(); }
}
const controller = new AbortController();
const interrupt = () => controller.abort(new RunnerError("SLOP_CASH_BUNDLE_INTERRUPTED"));
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try { await main(process.argv.slice(2), controller.signal); }
catch (error) {
  const code = error instanceof RunnerError ? error.code : "SLOP_CASH_BUNDLE_FAILED";
  process.stderr.write(JSON.stringify({ error: code }) + "\n");
  if (code === "SLOP_CASH_BUNDLE_ARGUMENTS") process.stderr.write(usage);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
