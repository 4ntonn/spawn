import { createHash } from "node:crypto";
import { posix } from "node:path";
import { setImmediate } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import {
  REPOSITORY_SOURCE_PROFILE as PROFILE,
  acquisitionReceiptBody,
  canonicalRepositoryData as canonical,
  type RepositoryAcquisitionReceipt,
} from "./contracts.ts";
import {
  verifyRepositoryArchive,
  type SourceFileIdentity,
} from "./acquisition.ts";
import {
  closed,
  parseRunnerJobManifest,
  runnerAssert as assert,
  runnerManifestBody,
  type RunnerJobManifest,
} from "./runner-contracts.ts";
import type { PreparedSourceBytes } from "./prepared-source.ts";
import {
  createPreparedSourceStage,
  createStageDirectory,
  sealStageDirectory,
  writeStageFile,
  writeStageSymlink,
  type PreparationGuard,
  type StageDirectory,
} from "./source-stage.ts";

const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => "sha256:" + sha256(canonical(value));
const gitHash = (kind: "tree" | "blob", bytes: Uint8Array) =>
  createHash("sha1")
    .update(kind + " " + bytes.byteLength + "\0")
    .update(bytes)
    .digest("hex");
const comparePaths = (a: string, b: string) =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));
const verifiedSourceBrand: unique symbol = Symbol("verified prepared source");
const verifiedSources = new WeakSet<object>();

export interface VerifiedPreparedSource {
  readonly [verifiedSourceBrand]: true;
  readonly manifest_hash: string;
  readonly receipt_hash: string;
  readonly archive: Readonly<RepositoryAcquisitionReceipt["archive"]>;
  readonly source: Readonly<RepositoryAcquisitionReceipt["source"]>;
  readonly files: readonly SourceFileIdentity[];
  /** Includes the root as an empty path and every empty gitlink placeholder. */
  readonly directories: readonly string[];
  readonly unmaterialized_gitlinks: readonly Readonly<{ path: string; commit: string }>[];
  readonly execution_admitted: false;
  readFile(path: string): Uint8Array;
}

export const SOURCE_MATERIALIZATION_LIMITS = Object.freeze({
  ...PROFILE.acquisition_limits,
  source_bytes: PROFILE.acquisition_limits.expanded_bytes,
  directories: PROFILE.acquisition_limits.members,
});
export type SourceMaterializationLimits = {
  readonly [K in keyof typeof SOURCE_MATERIALIZATION_LIMITS]: number;
};

function sourcePath(value: unknown): string {
  assert(
    typeof value === "string" && value.length > 0 &&
      Buffer.byteLength(value) <= 1024 &&
      !/[\\\u0000-\u001f\u007f]/.test(value) && !value.startsWith("/") &&
      value.split("/").every((part) =>
        part !== "" && part !== "." && part !== ".." &&
        part.toLowerCase() !== ".git" && Buffer.byteLength(part) <= 255),
    "SLOP_CASH_SOURCE_PATH",
  );
  return value;
}

function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    assert(false, "SLOP_CASH_SOURCE_ENCODING");
  }
}

function fileInventory(bytes: Buffer): SourceFileIdentity[] {
  const text = utf8(bytes);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    assert(false, "SLOP_CASH_SOURCE_INVENTORY");
  }
  assert(Array.isArray(raw) && raw.length > 0 &&
    raw.length <= PROFILE.acquisition_limits.members,
  "SLOP_CASH_SOURCE_INVENTORY");
  const files = raw.map((item) => {
    const value = closed(item, ["path", "mode", "git_blob_sha", "sha256", "bytes"]);
    assert(
      ["100644", "100755", "120000"].includes(String(value.mode)) &&
        typeof value.mode === "string" &&
        typeof value.git_blob_sha === "string" && /^[a-f0-9]{40}$/.test(value.git_blob_sha) &&
        typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256) &&
        Number.isSafeInteger(value.bytes) && Number(value.bytes) >= 0 &&
        Number(value.bytes) <= PROFILE.acquisition_limits.file_bytes,
      "SLOP_CASH_SOURCE_INVENTORY",
    );
    return {
      path: sourcePath(value.path),
      mode: value.mode,
      git_blob_sha: value.git_blob_sha,
      sha256: value.sha256,
      bytes: Number(value.bytes),
    };
  });
  assert(canonical(files) === text, "SLOP_CASH_SOURCE_INVENTORY_CANONICAL");
  assert(files.every((file, index) => index === 0 ||
    comparePaths(files[index - 1].path, file.path) < 0),
  "SLOP_CASH_SOURCE_INVENTORY_ORDER");
  return files;
}

type TreeEntry = {
  path: string;
  mode: string;
  type: "blob" | "tree" | "commit";
  sha: string;
  size?: number;
};

function reconstructTree(files: readonly SourceFileIdentity[]) {
  const entries = new Map<string, TreeEntry>();
  const directories = new Set<string>([""]);
  for (const file of files) {
    assert(!entries.has(file.path), "SLOP_CASH_SOURCE_INVENTORY");
    entries.set(file.path, {
      path: file.path, mode: file.mode, type: "blob",
      sha: file.git_blob_sha, size: file.bytes,
    });
  }
  for (const gitlink of PROFILE.unmaterialized_gitlinks) {
    assert(!entries.has(gitlink.path), "SLOP_CASH_SOURCE_INVENTORY");
    entries.set(gitlink.path, {
      path: gitlink.path, mode: "160000", type: "commit", sha: gitlink.commit,
    });
  }
  for (const entry of [...entries.values()]) {
    let directory = posix.dirname(entry.path);
    while (directory !== ".") {
      assert(!entries.has(directory), "SLOP_CASH_SOURCE_INVENTORY");
      directories.add(directory);
      directory = posix.dirname(directory);
    }
  }
  for (const directory of directories) {
    if (directory) entries.set(directory, {
      path: directory, mode: "040000", type: "tree", sha: "",
    });
  }
  assert(entries.size <= PROFILE.acquisition_limits.members,
    "SLOP_CASH_SOURCE_MEMBER_LIMIT");
  const children = new Map<string, TreeEntry[]>();
  for (const entry of entries.values()) {
    const parent = posix.dirname(entry.path);
    const key = parent === "." ? "" : parent;
    const list = children.get(key) ?? [];
    list.push(entry);
    children.set(key, list);
  }
  const treeObjects = new Map<string, Buffer>();
  for (const directory of [...directories].sort((a, b) =>
    b.split("/").length - a.split("/").length || comparePaths(b, a))) {
    const list = (children.get(directory) ?? []).sort((a, b) => comparePaths(
      posix.basename(a.path) + (a.type === "tree" ? "/" : ""),
      posix.basename(b.path) + (b.type === "tree" ? "/" : ""),
    ));
    const bytes = Buffer.concat(list.flatMap((entry) => [
      Buffer.from((entry.mode === "040000" ? "40000" : entry.mode) +
        " " + posix.basename(entry.path) + "\0"),
      Buffer.from(entry.sha, "hex"),
    ]));
    const hash = gitHash("tree", bytes);
    const prior = treeObjects.get(hash);
    assert(prior === undefined || prior.equals(bytes), "SLOP_CASH_SOURCE_TREE_HASH");
    treeObjects.set(hash, bytes);
    if (directory) entries.get(directory)!.sha = hash;
    else assert(hash === PROFILE.repository.tree, "SLOP_CASH_SOURCE_TREE_HASH");
  }
  return {
    treeObjects,
    tree: {
      sha: PROFILE.repository.tree,
      truncated: false,
      tree: [...entries.values()].sort((a, b) => comparePaths(a.path, b.path)),
    },
    directories: [...directories, ...PROFILE.unmaterialized_gitlinks.map((x) => x.path)]
      .sort((a, b) => a.split("/").length - b.split("/").length || comparePaths(a, b)),
  };
}

function decodedFiles(archive: Buffer, files: SourceFileIdentity[]) {
  const tar = gunzipSync(archive, { maxOutputLength: PROFILE.acquisition_limits.expanded_bytes });
  const expected = new Map(files.map((file) => [file.path, file]));
  const contents = new Map<string, Buffer>();
  const root = "SlopDotCash-proximityprize-" + PROFILE.repository.commit.slice(0, 7);
  const field = (bytes: Buffer) => utf8(bytes.subarray(0,
    bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0)));
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(header.subarray(124, 136)).trim(), 8);
    const start = offset + 512;
    assert(Number.isSafeInteger(size) && size >= 0 &&
      size <= PROFILE.acquisition_limits.file_bytes && start + size <= tar.length,
    "SLOP_CASH_SOURCE_DECODE");
    offset = start + Math.ceil(size / 512) * 512;
    const type = String.fromCharCode(header[156] || 48);
    if (type === "g" || type === "5") continue;
    const prefix = field(header.subarray(345, 500));
    const full = (prefix ? prefix + "/" : "") + field(header.subarray(0, 100));
    assert(full.startsWith(root + "/"), "SLOP_CASH_SOURCE_DECODE");
    const path = sourcePath(full.slice(root.length + 1));
    const identity = expected.get(path);
    assert(identity && !contents.has(path) && ["0", "2"].includes(type),
      "SLOP_CASH_SOURCE_DECODE");
    const bytes = type === "2" ? Buffer.from(field(header.subarray(157, 257))) : tar.subarray(start, start + size);
    assert(bytes.length === identity.bytes && sha256(bytes) === identity.sha256 &&
      gitHash("blob", bytes) === identity.git_blob_sha,
    "SLOP_CASH_SOURCE_DECODE");
    if (type === "2") {
      const target = utf8(bytes);
      assert(identity.mode === "120000" && !target.startsWith("/") &&
        !/[\\\u0000-\u001f\u007f]/.test(target) && target.split("/").every((part) => part && part !== "."),
      "SLOP_CASH_SOURCE_SYMLINK");
      const destination = posix.normalize(posix.join(posix.dirname(path), target));
      const targetFile = expected.get(destination);
      assert(!destination.startsWith("../") && targetFile && targetFile.mode !== "120000",
        "SLOP_CASH_SOURCE_SYMLINK");
    }
    contents.set(path, bytes);
  }
  assert(contents.size === files.length, "SLOP_CASH_SOURCE_DECODE");
  return contents;
}

export function verifyPreparedSource(
  rawManifest: RunnerJobManifest,
  source: PreparedSourceBytes,
): VerifiedPreparedSource {
  const manifest = parseRunnerJobManifest(rawManifest);
  assert(manifest.manifest_hash === digest(runnerManifestBody(manifest)),
    "SLOP_CASH_SOURCE_MANIFEST_HASH");
  const receipt = manifest.source.receipt;
  assert(receipt.receipt_hash === digest(acquisitionReceiptBody(receipt)),
    "SLOP_CASH_SOURCE_RECEIPT_HASH");
  const input = closed(source, ["archive", "files_manifest"]);
  assert(input.archive instanceof Uint8Array && input.archive.byteLength > 0 &&
    input.archive.byteLength <= PROFILE.acquisition_limits.compressed_bytes,
  "SLOP_CASH_SOURCE_COMPRESSED_LIMIT");
  assert(input.files_manifest instanceof Uint8Array && input.files_manifest.byteLength > 0 &&
    input.files_manifest.byteLength <= PROFILE.acquisition_limits.metadata_bytes,
  "SLOP_CASH_SOURCE_METADATA_LIMIT");
  const archive = Buffer.from(input.archive);
  const inventory = Buffer.from(input.files_manifest);
  assert(archive.length === receipt.archive.compressed_bytes &&
    sha256(archive) === receipt.archive.sha256,
  "SLOP_CASH_SOURCE_ARCHIVE_HASH");
  assert(sha256(inventory) === receipt.source.files_manifest_sha256,
    "SLOP_CASH_SOURCE_INVENTORY_HASH");
  const files = fileInventory(inventory);
  const reconstructed = reconstructTree(files);
  const verified = verifyRepositoryArchive({
    archive, tree: reconstructed.tree, transport: receipt.archive.transport,
  });
  assert(canonical(verified.files) === inventory.toString("utf8"),
    "SLOP_CASH_SOURCE_INVENTORY_MISMATCH");
  const { files: _files, ...facts } = verified;
  const expectedReceipt = {
    ...receipt, ...facts, source: { ...facts.source, retained: true },
  };
  assert(canonical(expectedReceipt) === canonical(receipt),
    "SLOP_CASH_SOURCE_RECEIPT_MISMATCH");
  const contents = decodedFiles(archive, files);
  const result = Object.freeze({
    [verifiedSourceBrand]: true as const,
    manifest_hash: manifest.manifest_hash,
    receipt_hash: receipt.receipt_hash,
    archive: Object.freeze({ ...receipt.archive }),
    source: Object.freeze({ ...receipt.source }),
    files: Object.freeze(files.map((file) => Object.freeze(file))),
    directories: Object.freeze(reconstructed.directories),
    unmaterialized_gitlinks: Object.freeze(receipt.unmaterialized_gitlinks.map((item) => Object.freeze(item))),
    execution_admitted: false as const,
    readFile(path: string): Uint8Array {
      const bytes = contents.get(path);
      assert(bytes, "SLOP_CASH_SOURCE_FILE_NOT_FOUND");
      return Uint8Array.from(bytes);
    },
  });
  verifiedSources.add(result);
  return result;
}

export function assertVerifiedPreparedSource(
  rawManifest: RunnerJobManifest,
  source: unknown,
): asserts source is VerifiedPreparedSource {
  assert(source !== null && typeof source === "object" && verifiedSources.has(source),
    "SLOP_CASH_SOURCE_UNVERIFIED");
  const manifest = parseRunnerJobManifest(rawManifest);
  assert(manifest.manifest_hash === digest(runnerManifestBody(manifest)) &&
    (source as VerifiedPreparedSource).manifest_hash === manifest.manifest_hash &&
    (source as VerifiedPreparedSource).receipt_hash === manifest.source.receipt.receipt_hash,
  "SLOP_CASH_SOURCE_MANIFEST_HASH");
}

function checkedLimits(raw: Partial<SourceMaterializationLimits> = {}): SourceMaterializationLimits {
  assert(raw !== null && typeof raw === "object" && !Array.isArray(raw) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(raw)),
  "SLOP_CASH_SOURCE_LIMIT_INVALID");
  const result: { -readonly [K in keyof SourceMaterializationLimits]: number } = {
    ...SOURCE_MATERIALIZATION_LIMITS,
  };
  for (const key of Reflect.ownKeys(raw)) {
    assert(typeof key === "string" && Object.hasOwn(result, key),
      "SLOP_CASH_SOURCE_LIMIT_INVALID");
    const descriptor = Object.getOwnPropertyDescriptor(raw, key)!;
    assert("value" in descriptor && Number.isSafeInteger(descriptor.value) &&
      descriptor.value >= 0 &&
      descriptor.value <= SOURCE_MATERIALIZATION_LIMITS[key as keyof SourceMaterializationLimits],
    "SLOP_CASH_SOURCE_LIMIT_INVALID");
    result[key as keyof SourceMaterializationLimits] = descriptor.value;
  }
  return result;
}

function enforceLimits(
  archive: RepositoryAcquisitionReceipt["archive"],
  source: RepositoryAcquisitionReceipt["source"],
  limits: SourceMaterializationLimits,
) {
  assert(archive.compressed_bytes <= limits.compressed_bytes,
    "SLOP_CASH_SOURCE_COMPRESSED_LIMIT");
  assert(archive.expanded_bytes <= limits.expanded_bytes,
    "SLOP_CASH_SOURCE_EXPANDED_LIMIT");
  assert(source.source_bytes <= limits.source_bytes,
    "SLOP_CASH_SOURCE_BYTES_LIMIT");
  const directoryCount = source.tree_count + PROFILE.unmaterialized_gitlinks.length;
  assert(directoryCount <= limits.directories, "SLOP_CASH_SOURCE_DIRECTORY_LIMIT");
  assert(source.blob_count + directoryCount <= limits.members,
    "SLOP_CASH_SOURCE_MEMBER_LIMIT");
}

export function preparedSourceGitTrees(source: VerifiedPreparedSource): ReadonlyMap<string, Buffer> {
  assert(verifiedSources.has(source), "SLOP_CASH_SOURCE_UNVERIFIED");
  return reconstructTree(source.files).treeObjects;
}

export interface PreparedSourceDirectory {
  readonly directories: ReadonlyMap<string, PreparedSourceDirectory>;
  readonly files: ReadonlyMap<string, SourceFileIdentity>;
}

export function preparedSourceLayout(source: VerifiedPreparedSource): PreparedSourceDirectory {
  type Directory = {
    directories: Map<string, Directory>;
    files: Map<string, SourceFileIdentity>;
  };
  assert(verifiedSources.has(source), "SLOP_CASH_SOURCE_UNVERIFIED");
  const root: Directory = { directories: new Map(), files: new Map() };
  const directories = new Map([["", root]]);
  const parentOf = (path: string) => {
    const parent = posix.dirname(path);
    return directories.get(parent === "." ? "" : parent)!;
  };
  for (const path of source.directories) {
    if (!path) continue;
    const directory: Directory = { directories: new Map(), files: new Map() };
    parentOf(path).directories.set(posix.basename(path), directory);
    directories.set(path, directory);
  }
  for (const file of source.files) parentOf(file.path).files.set(posix.basename(file.path), file);
  return root;
}

export async function writeStagedSource(
  directory: StageDirectory,
  layout: PreparedSourceDirectory,
  source: VerifiedPreparedSource,
  signal: PreparationGuard,
) {
  for (const [name, file] of layout.files) {
    signal.throwIfAborted();
    const bytes = source.readFile(file.path);
    if (file.mode === "120000") await writeStageSymlink(directory, name, utf8(bytes));
    else await writeStageFile(directory, name, bytes, file.mode === "100755" ? 0o500 : 0o400);
  }
  for (const [name, branch] of layout.directories) {
    signal.throwIfAborted();
    const child = await createStageDirectory(directory, name);
    try {
      await writeStagedSource(child, branch, source, signal);
      await sealStageDirectory(child);
    } finally {
      await child.handle.close();
    }
  }
}

export interface MaterializedPreparedSource {
  readonly directory: string;
  readonly manifest_hash: string;
  readonly receipt_hash: string;
  readonly archive_sha256: string;
  readonly files_manifest_sha256: string;
  readonly file_count: number;
  readonly directory_count: number;
  readonly source_bytes: number;
  readonly execution_admitted: false;
  readonly verified_source: VerifiedPreparedSource;
}

export async function materializeVerifiedSource(options: {
  verifiedSource: VerifiedPreparedSource;
  destinationParent: string;
  signal: AbortSignal;
  limits?: Partial<SourceMaterializationLimits>;
}): Promise<MaterializedPreparedSource> {
  const { signal, verifiedSource: verified } = options;
  signal.throwIfAborted();
  assert(verified !== null && typeof verified === "object" && verifiedSources.has(verified),
    "SLOP_CASH_SOURCE_UNVERIFIED");
  const limits = checkedLimits(options.limits);
  enforceLimits(verified.archive, verified.source, limits);
  assert(Buffer.byteLength(canonical(verified.files)) <= limits.metadata_bytes,
    "SLOP_CASH_SOURCE_METADATA_LIMIT");
  assert(verified.files.every((file) => file.bytes <= limits.file_bytes),
    "SLOP_CASH_SOURCE_FILE_LIMIT");
  assert(verified.directories.length <= limits.directories &&
    verified.files.length + verified.directories.length <= limits.members,
  "SLOP_CASH_SOURCE_DIRECTORY_LIMIT");
  await setImmediate();
  signal.throwIfAborted();
  const stage = await createPreparedSourceStage(options.destinationParent, ".slop-source-", signal);
  let published = false;
  try {
    await writeStagedSource(stage.root, preparedSourceLayout(verified), verified, signal);
    await sealStageDirectory(stage.root);
    const directory = await stage.publish();
    published = true;
    return Object.freeze({
      directory,
      manifest_hash: verified.manifest_hash,
      receipt_hash: verified.receipt_hash,
      archive_sha256: verified.archive.sha256,
      files_manifest_sha256: verified.source.files_manifest_sha256,
      file_count: verified.files.length,
      directory_count: verified.directories.length,
      source_bytes: verified.source.source_bytes,
      execution_admitted: false as const,
      verified_source: verified,
    });
  } finally {
    await stage.close(published);
  }
}

export async function materializePreparedSource(options: {
  manifest: RunnerJobManifest;
  source: PreparedSourceBytes;
  destinationParent: string;
  signal: AbortSignal;
  limits?: Partial<SourceMaterializationLimits>;
}): Promise<MaterializedPreparedSource> {
  options.signal.throwIfAborted();
  const limits = checkedLimits(options.limits);
  const manifest = parseRunnerJobManifest(options.manifest);
  enforceLimits(manifest.source.receipt.archive, manifest.source.receipt.source, limits);
  await setImmediate();
  options.signal.throwIfAborted();
  const verifiedSource = verifyPreparedSource(manifest, options.source);
  await setImmediate();
  options.signal.throwIfAborted();
  return materializeVerifiedSource({
    verifiedSource,
    destinationParent: options.destinationParent,
    signal: options.signal,
    limits,
  });
}
