/** Read retained content addresses only, through the live acquisition owner's
 * reconcile. Never opens its exclusively owned acquisition.sqlite. No extraction
 * or repository command execution occurs on this host. The exact verified archive
 * and canonical inventory are transferred to the qualified isolated runtime. */
import { constants } from "node:fs";
import { open, lstat, realpath } from "node:fs/promises";
import { join, resolve, parse } from "node:path";
import { createHash } from "node:crypto";
import {
  REPOSITORY_SOURCE_PROFILE,
  acquisitionReceiptBody,
  canonicalRepositoryData,
  parseAcquisitionObservation,
  parseAcquisitionRequest,
  parseAcquisitionReceipt,
  type RepositoryAcquisitionPort,
} from "./contracts.ts";
import {
  runnerAssert,
  runnerHash,
  type RunnerJobManifest,
} from "./runner-contracts.ts";
export interface PreparedSourceBytes {
  archive: Uint8Array;
  files_manifest: Uint8Array;
}
const sha = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
async function checkedDirectory(directory: string) {
  const absolute = resolve(directory);
  let cursor = parse(absolute).root;
  for (const part of absolute.slice(cursor.length).split("/").filter(Boolean)) {
    cursor = join(cursor, part);
    const stat = await lstat(cursor);
    runnerAssert(
      stat.isDirectory() && !stat.isSymbolicLink(),
      "SLOP_CASH_SOURCE_DIRECTORY_INVALID",
    );
  }
  runnerAssert(
    (await realpath(absolute)) === absolute,
    "SLOP_CASH_SOURCE_DIRECTORY_INVALID",
  );
  const stat = await lstat(absolute);
  runnerAssert(
    stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0,
    "SLOP_CASH_SOURCE_DIRECTORY_INVALID",
  );
  return absolute;
}
async function readExact(
  directory: string,
  name: string,
  maximum: number,
  hash: string,
  size?: number,
) {
  const handle = await open(
    join(directory, name),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    runnerAssert(
      stat.isFile() &&
        stat.size <= maximum &&
        (size === undefined || stat.size === size),
      "SLOP_CASH_SOURCE_CACHE_INVALID",
    );
    // Allocate bounded storage and reject both shrinkage and growth, including
    // content changed after stat. Never unbounded FileHandle.readFile().
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      runnerAssert(result.bytesRead > 0, "SLOP_CASH_SOURCE_CACHE_INVALID");
      offset += result.bytesRead;
    }
    const extra = await handle.read(Buffer.alloc(1), 0, 1, offset);
    runnerAssert(
      extra.bytesRead === 0 && sha(bytes) === hash,
      "SLOP_CASH_SOURCE_CACHE_INVALID",
    );
    return bytes;
  } finally {
    await handle.close();
  }
}
export function createPreparedSourceReader(options: {
  stateDirectory: string;
  acquisition: RepositoryAcquisitionPort;
}) {
  return async (
    manifest: RunnerJobManifest,
    signal: AbortSignal,
  ): Promise<PreparedSourceBytes> => {
    signal.throwIfAborted();
    const request = parseAcquisitionRequest(manifest.source.request),
      expected = parseAcquisitionReceipt(manifest.source.receipt);
    runnerAssert(
      canonicalRepositoryData(options.acquisition.identity) ===
        canonicalRepositoryData(request.service_identity),
      "SLOP_CASH_SOURCE_IDENTITY",
    );
    const observation = parseAcquisitionObservation(
      await options.acquisition.reconcile(request, signal),
    );
    runnerAssert(
      observation.state === "completed" &&
        observation.preparation_id === request.preparation_id &&
        observation.request_hash === request.request_hash &&
        canonicalRepositoryData(observation.service_identity) ===
          canonicalRepositoryData(request.service_identity) &&
        canonicalRepositoryData(observation.receipt) ===
          canonicalRepositoryData(expected),
      "SLOP_CASH_SOURCE_ORIGINAL_MISMATCH",
    );
    runnerAssert(
      expected.receipt_hash ===
        (await runnerHash(acquisitionReceiptBody(expected))),
      "SLOP_CASH_SOURCE_RECEIPT_HASH",
    );
    const directory = await checkedDirectory(options.stateDirectory),
      limits = REPOSITORY_SOURCE_PROFILE.acquisition_limits;
    const archive = await readExact(
      directory,
      expected.archive.sha256 + ".tar.gz",
      limits.compressed_bytes,
      expected.archive.sha256,
      expected.archive.compressed_bytes,
    );
    const files_manifest = await readExact(
      directory,
      expected.source.files_manifest_sha256 + ".files.json",
      limits.metadata_bytes,
      expected.source.files_manifest_sha256,
    );
    signal.throwIfAborted();
    return { archive, files_manifest };
  };
}
