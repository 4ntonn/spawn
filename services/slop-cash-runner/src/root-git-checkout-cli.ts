import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { canonicalRepositoryData as canonical, REPOSITORY_SOURCE_PROFILE as PROFILE } from "./contracts.ts";
import { parseRunnerJobManifest, RunnerError, runnerAssert as assert } from "./runner-contracts.ts";
import {
  materializeRootGitCheckout, materializeDependencyGitCheckout, verifyDependencyGitCheckout,
  materializeHistoricalGitCheckout,
  verifyHistoricalGitCheckout,
  ROOT_GIT_CHECKOUT_LIMITS, DEPENDENCY_CHECKOUT_LIMITS,
  verifyRootGitCheckout,
} from "./root-git-checkout.ts";
import { verifyPreparedSource } from "./source-materializer.ts";
import { descriptorPath, directoryFlags, sameInode } from "./source-stage.ts";

const usage = [
  "Usage:",
  "  npm run prepare-root-git -- materialize MANIFEST.json ARCHIVE.tar.gz FILES.json COMMIT.raw PRIVATE_PARENT",
  "  npm run prepare-root-git -- verify MANIFEST.json ARCHIVE.tar.gz FILES.json COMMIT.raw CHECKOUT_ROOT",
  "  npm run prepare-root-git -- materialize-history MANIFEST.json ARCHIVE.tar.gz FILES.json COMMIT.raw HISTORICAL_INPUT_DIR PRIVATE_PARENT",
  "  npm run prepare-root-git -- verify-history MANIFEST.json ARCHIVE.tar.gz FILES.json COMMIT.raw HISTORICAL_INPUT_DIR CHECKOUT_ROOT",
  "  npm run prepare-root-git -- materialize-dependencies MANIFEST.json ARCHIVE.tar.gz FILES.json COMMIT.raw HISTORICAL_INPUT_DIR DEPENDENCY_OBJECTS_DIR PRIVATE_PARENT",
  "  npm run prepare-root-git -- verify-dependencies MANIFEST.json ARCHIVE.tar.gz FILES.json COMMIT.raw HISTORICAL_INPUT_DIR DEPENDENCY_OBJECTS_DIR CHECKOUT_ROOT",
  "",
].join("\n");

async function readInput(path: string, maximum: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const absolute = resolve(path);
  const root = parse(absolute).root;
  let parent = await open(root, directoryFlags);
  try {
    for (const part of dirname(absolute).slice(root.length).split("/").filter(Boolean)) {
      signal.throwIfAborted();
      const next = await open(join(descriptorPath(parent), part), directoryFlags);
      await parent.close();
      parent = next;
    }
    const handle = await open(join(descriptorPath(parent), basename(absolute)),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat({ bigint: true });
      assert(before.isFile() && before.nlink === 1n && before.size > 0n &&
        before.size <= BigInt(maximum), "SLOP_CASH_ROOT_GIT_INPUT_LIMIT");
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        assert(bytesRead > 0, "SLOP_CASH_ROOT_GIT_INPUT_CHANGED");
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      assert(sameInode(before, after) && before.nlink === after.nlink &&
        before.size === after.size && before.mode === after.mode &&
        before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs,
      "SLOP_CASH_ROOT_GIT_INPUT_CHANGED");
      signal.throwIfAborted();
      return bytes;
    } finally {
      await handle.close();
    }
  } finally {
    await parent.close();
  }
}

async function main(args: string[], signal: AbortSignal) {
  if (args.length === 1 && args[0] === "--help") {
    process.stdout.write(usage);
    return;
  }
  assert(process.platform === "linux", "SLOP_CASH_ROOT_GIT_PLATFORM");
  const [operation, manifestPath, archivePath, filesPath, commitPath] = args;
  const historical = operation === "materialize-history" || operation === "verify-history";
  const dependencies = operation === "materialize-dependencies" || operation === "verify-dependencies";
  if (dependencies) signal = AbortSignal.any([signal, AbortSignal.timeout(DEPENDENCY_CHECKOUT_LIMITS.elapsed_ms)]);
  assert(args.length === (dependencies ? 8 : historical ? 7 : 6) && args.every(Boolean) &&
    (dependencies || historical || operation === "materialize" || operation === "verify"), "SLOP_CASH_ROOT_GIT_ARGUMENTS");
  const destination = args.at(-1)!;
  const manifestBytes = await readInput(manifestPath, 128 * 1024, signal);
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  } catch {
    throw new RunnerError("SLOP_CASH_ROOT_GIT_INPUT_INVALID");
  }
  const manifest = parseRunnerJobManifest(rawManifest);
  const rootCommitBytes = await readInput(commitPath, ROOT_GIT_CHECKOUT_LIMITS.commit_bytes, signal);
  const archive = await readInput(archivePath, PROFILE.acquisition_limits.compressed_bytes, signal);
  const files_manifest = await readInput(filesPath, PROFILE.acquisition_limits.metadata_bytes, signal);
  const verifiedSource = verifyPreparedSource(manifest, { archive, files_manifest });
  await setImmediate();
  signal.throwIfAborted();
  const input = { manifest, verifiedSource, rootCommitBytes, signal };
  const dependencyInput = () => ({...input, historicalInputDirectory: resolve(args[5]), dependencyObjectsDirectory: resolve(args[6])});
  const receipt = dependencies
    ? operation === "materialize-dependencies"
      ? await materializeDependencyGitCheckout({...dependencyInput(), destinationParent: destination})
      : await verifyDependencyGitCheckout({...dependencyInput(), checkoutRoot: destination})
    : historical
    ? operation === "materialize-history"
      ? await materializeHistoricalGitCheckout({ ...input, historicalInputDirectory: resolve(args[5]), destinationParent: destination })
      : await verifyHistoricalGitCheckout({ ...input, historicalInputDirectory: resolve(args[5]), checkoutRoot: destination })
    : operation === "materialize"
      ? await materializeRootGitCheckout({ ...input, destinationParent: destination })
      : await verifyRootGitCheckout({ ...input, checkoutRoot: destination });
  signal.throwIfAborted();
  process.stdout.write(canonical(receipt) + "\n");
}

const controller = new AbortController();
const interrupt = () => controller.abort(new RunnerError("SLOP_CASH_ROOT_GIT_INTERRUPTED"));
process.on("SIGINT", interrupt);
process.on("SIGTERM", interrupt);
try {
  await main(process.argv.slice(2), controller.signal);
} catch (error) {
  const code = error !== null && typeof error === "object" && "code" in error &&
    typeof error.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(error.code)
    ? error.code : "SLOP_CASH_ROOT_GIT_FAILED";
  process.stderr.write(JSON.stringify({ error: code }) + "\n");
  if (code === "SLOP_CASH_ROOT_GIT_ARGUMENTS") process.stderr.write(usage);
  process.exitCode = 1;
} finally {
  process.removeListener("SIGINT", interrupt);
  process.removeListener("SIGTERM", interrupt);
}
