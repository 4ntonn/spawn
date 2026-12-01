import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import {
  lstat, mkdir, open, opendir, readlink, rename, symlink,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, join, parse, posix, resolve } from "node:path";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import {
  closed, parseRunnerJobManifest, RunnerError, runnerAssert as assert,
  runnerManifestBody, type RunnerJobManifest,
} from "./runner-contracts.ts";

export const DEPENDENCY_BUNDLE_SCHEMA = "spawn.slop-cash.dependency-bundle.v1" as const;
export const DEPENDENCY_BUNDLE_LIMITS = Object.freeze({
  metadata_bytes: 64 * 1024 * 1024,
  file_bytes: 8 * 1024 * 1024 * 1024,
  total_bytes: 128 * 1024 * 1024 * 1024,
  entries: 500_000,
  files: 400_000,
  directories: 100_000,
  symlinks: 25_000,
  path_bytes: 4096,
  path_depth: 64,
});
export type DependencyBundleLimits = { readonly [K in keyof typeof DEPENDENCY_BUNDLE_LIMITS]: number };
export interface DependencyBundleSpecification {
  source_commit: string;
  source_tree: string;
  source_inventory_sha256: string;
  image_digest: string;
  toolchain_hash: string;
  platform: { os: "linux"; architecture: "x86_64" | "aarch64"; abi: string };
  command: readonly string[];
}
export type DependencyBundleEntry =
  | { path: string; type: "directory"; mode: "0500" }
  | { path: string; type: "file"; mode: "0400" | "0500"; bytes: number; sha256: string }
  | { path: string; type: "symlink"; target: string };
export interface DependencyBundleManifest {
  schema_version: typeof DEPENDENCY_BUNDLE_SCHEMA;
  bindings: DependencyBundleSpecification;
  entries: readonly DependencyBundleEntry[];
  totals: { files: number; directories: number; symlinks: number; bytes: number };
}
export interface InstalledDependencyBundleReference {
  dependency_manifest_hash: string;
  source_tree: string;
  source_inventory_sha256: string;
  toolchain_hash: string;
  image_digest: string;
  platform?: DependencyBundleSpecification["platform"];
}
export interface DependencyBundleSnapshot {
  readonly directory: string;
  readonly bundle_root: string;
  readonly manifest_path: string;
  readonly manifest_hash: string;
  readonly manifest: DependencyBundleManifest;
  readonly execution_admitted: false;
}
const bundleBrand: unique symbol = Symbol("verified dependency bundle");
export interface VerifiedDependencyBundle {
  readonly [bundleBrand]: true;
  readonly bundle_root: string;
  readonly rootfs: string;
  readonly checkout: string;
  readonly manifest_hash: string;
  readonly manifest: DependencyBundleManifest;
  readonly execution_admitted: false;
  openDirectory(kind: "rootfs" | "checkout"): Promise<FileHandle>;
  reverify(signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
}
const verifiedBundles = new WeakMap<object, { jobHash: string; open: boolean }>();
const sha256 = (value: Uint8Array | string) => "sha256:" + createHash("sha256").update(value).digest("hex");
const fail = (code: string): never => { throw new RunnerError("SLOP_CASH_BUNDLE_" + code); };
function check(value: unknown, code: string): asserts value {
  if (!value) fail(code);
}
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const fdPath = (handle: FileHandle) => "/proc/self/fd/" + handle.fd;
const sameInode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const sameStat = (a: Stats, b: Stats) => sameInode(a, b) && a.mode === b.mode &&
  a.uid === b.uid && a.gid === b.gid && a.nlink === b.nlink && a.size === b.size &&
  a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const comparePaths = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function freeze<T extends object>(value: T): T {
  for (const part of Object.values(value)) if (part !== null && typeof part === "object") freeze(part);
  return Object.freeze(value);
}
function utf8(value: Uint8Array): string {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(value); }
  catch { return fail("ENCODING"); }
}
function limitsFor(raw: Partial<DependencyBundleLimits> = {}): DependencyBundleLimits {
  check(raw !== null && typeof raw === "object" && !Array.isArray(raw) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(raw)), "LIMIT");
  const limits: { -readonly [K in keyof DependencyBundleLimits]: number } = { ...DEPENDENCY_BUNDLE_LIMITS };
  for (const key of Reflect.ownKeys(raw)) {
    check(typeof key === "string" && Object.hasOwn(limits, key), "LIMIT");
    const property = Object.getOwnPropertyDescriptor(raw, key)!;
    check("value" in property && Number.isSafeInteger(property.value) && property.value >= 0 &&
      property.value <= DEPENDENCY_BUNDLE_LIMITS[key as keyof DependencyBundleLimits], "LIMIT");
    limits[key as keyof DependencyBundleLimits] = property.value;
  }
  return limits;
}
function integer(value: unknown, maximum: number): number {
  check(Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= maximum, "LIMIT");
  return Number(value);
}
function hash(value: unknown): string {
  check(typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value), "HASH");
  return value;
}
function rawHash(value: unknown, length: 40 | 64): string {
  check(typeof value === "string" && new RegExp("^[a-f0-9]{" + length + "}$").test(value), "HASH");
  return value;
}
function pathValue(value: unknown, limits: DependencyBundleLimits, root = false): string {
  check(typeof value === "string" && (root && value === "" || value.length > 0) &&
    !/[\\\u0000-\u001f\u007f]/.test(value) && !value.startsWith("/") &&
    Buffer.byteLength(value) <= limits.path_bytes &&
    Buffer.from(value).toString("utf8") === value, "PATH");
  if (value === "") return value;
  const parts = value.split("/");
  check(parts.length <= limits.path_depth && parts.every((part) =>
    part !== "" && part !== "." && part !== ".." && Buffer.byteLength(part) <= 255), "PATH");
  check(parts[0] === "rootfs" || parts[0] === "checkout", "LAYOUT");
  return value;
}
function targetValue(value: unknown, limits: DependencyBundleLimits): string {
  check(typeof value === "string" && value.length > 0 && !value.startsWith("/") && !value.includes("//") &&
    !/[\\\u0000-\u001f\u007f]/.test(value) && Buffer.byteLength(value) <= limits.path_bytes &&
    Buffer.from(value).toString("utf8") === value &&
    value.split("/").every((part) => Buffer.byteLength(part) <= 255), "SYMLINK");
  return value;
}
function specification(raw: unknown): DependencyBundleSpecification {
  const value = closed(raw, ["source_commit", "source_tree", "source_inventory_sha256", "image_digest", "toolchain_hash", "platform", "command"]);
  const platform = closed(value.platform, ["os", "architecture", "abi"]);
  check(platform.os === "linux" && ["x86_64", "aarch64"].includes(String(platform.architecture)) &&
    typeof platform.abi === "string" && /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(platform.abi), "PLATFORM");
  check(Array.isArray(value.command) && value.command.length > 0 && value.command.length <= 64 &&
    value.command.every((arg) => typeof arg === "string" && arg.length > 0 &&
      Buffer.byteLength(arg) <= 4096 && !/[\u0000-\u001f\u007f]/.test(arg)) &&
    Buffer.byteLength(canonical(value.command)) <= 16 * 1024, "COMMAND");
  return {
    source_commit: rawHash(value.source_commit, 40),
    source_tree: rawHash(value.source_tree, 40),
    source_inventory_sha256: rawHash(value.source_inventory_sha256, 64),
    image_digest: hash(value.image_digest),
    toolchain_hash: hash(value.toolchain_hash),
    platform: { os: "linux", architecture: platform.architecture as "x86_64" | "aarch64", abi: platform.abi as string },
    command: [...value.command] as string[],
  };
}
function validateEntries(raw: unknown, limits: DependencyBundleLimits): {
  entries: DependencyBundleEntry[];
  totals: DependencyBundleManifest["totals"];
} {
  check(Array.isArray(raw) && raw.length >= 3 && raw.length <= limits.entries, "LIMIT");
  const entries: DependencyBundleEntry[] = [];
  const byPath = new Map<string, DependencyBundleEntry>();
  const totals = { files: 0, directories: 0, symlinks: 0, bytes: 0 };
  for (const item of raw) {
    check(item !== null && typeof item === "object", "ENTRY");
    const kind = Object.getOwnPropertyDescriptor(item, "type");
    check(kind && "value" in kind && ["directory", "file", "symlink"].includes(kind.value), "ENTRY");
    let entry: DependencyBundleEntry;
    if (kind.value === "directory") {
      const value = closed(item, ["path", "type", "mode"]);
      check(value.mode === "0500", "MODE");
      entry = { path: pathValue(value.path, limits, true), type: "directory", mode: "0500" };
      totals.directories++;
    } else if (kind.value === "file") {
      const value = closed(item, ["path", "type", "mode", "bytes", "sha256"]);
      check(value.mode === "0400" || value.mode === "0500", "MODE");
      entry = { path: pathValue(value.path, limits), type: "file", mode: value.mode,
        bytes: integer(value.bytes, limits.file_bytes), sha256: hash(value.sha256) };
      totals.files++;
      totals.bytes += entry.bytes;
    } else {
      const value = closed(item, ["path", "type", "target"]);
      entry = { path: pathValue(value.path, limits), type: "symlink", target: targetValue(value.target, limits) };
      totals.symlinks++;
    }
    check(Number.isSafeInteger(totals.bytes) && totals.bytes <= limits.total_bytes &&
      totals.files <= limits.files && totals.directories <= limits.directories && totals.symlinks <= limits.symlinks, "LIMIT");
    check(entries.length === 0 ? entry.path === "" && entry.type === "directory" :
      comparePaths(entries[entries.length - 1].path, entry.path) < 0, "ORDER");
    if (entry.path !== "") {
      const parent = posix.dirname(entry.path);
      check(byPath.get(parent === "." ? "" : parent)?.type === "directory", "PARENT");
    }
    entries.push(entry);
    byPath.set(entry.path, entry);
  }
  check(byPath.get("rootfs")?.type === "directory" && byPath.get("checkout")?.type === "directory", "LAYOUT");
  for (const entry of entries) {
    if (entry.type !== "symlink") continue;
    const component = entry.path.split("/")[0];
    const pending = entry.path.split("/");
    const resolved: string[] = [];
    let links = 0;
    while (pending.length > 0) {
      const part = pending.shift()!;
      if (part === "." || part === "") continue;
      if (part === "..") {
        check(resolved.length > 1, "SYMLINK");
        resolved.pop();
        continue;
      }
      const candidate = [...resolved, part].join("/");
      const target = byPath.get(candidate);
      check(target, "SYMLINK");
      if (target.type === "symlink") {
        check(++links <= 40, "SYMLINK");
        pending.unshift(...target.target.split("/"));
      } else {
        resolved.push(part);
        check(resolved[0] === component, "SYMLINK");
        check(pending.length === 0 || target.type === "directory", "SYMLINK");
      }
    }
  }
  return { entries, totals };
}
export function parseDependencyBundleManifest(
  bytes: Uint8Array,
  loweredLimits?: Partial<DependencyBundleLimits>,
): DependencyBundleManifest {
  const limits = limitsFor(loweredLimits);
  check(bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= limits.metadata_bytes, "METADATA_LIMIT");
  const text = utf8(bytes);
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return fail("MANIFEST"); }
  check(canonical(raw) === text, "NONCANONICAL");
  const value = closed(raw, ["schema_version", "bindings", "entries", "totals"]);
  check(value.schema_version === DEPENDENCY_BUNDLE_SCHEMA, "VERSION");
  const validated = validateEntries(value.entries, limits);
  const totals = closed(value.totals, ["files", "directories", "symlinks", "bytes"]);
  check(canonical(totals) === canonical(validated.totals), "TOTALS");
  return freeze({ schema_version: DEPENDENCY_BUNDLE_SCHEMA,
    bindings: specification(value.bindings), ...validated });
}

type HeldRoot = { path: string; handle: FileHandle; stat: Stats };
async function checkedRoot(value: string, destination: boolean): Promise<HeldRoot> {
  check(process.platform === "linux" && typeof process.getuid === "function" &&
    typeof value === "string" && isAbsolute(value) && resolve(value) === value &&
    !/[\u0000-\u001f\u007f]/.test(value), "ROOT");
  let handle: FileHandle | undefined;
  try {
    const root = parse(value).root;
    handle = await open(root, directoryFlags);
    const parts = value.slice(root.length).split("/").filter(Boolean);
    const checkDirectory = async (leaf: boolean) => {
      const stat = await handle!.stat();
      check(stat.isDirectory() && (stat.uid === process.getuid!() || !leaf && stat.uid === 0 || !destination && stat.uid === 0) &&
        (leaf && destination ? (stat.mode & 0o7777) === 0o700 : (stat.mode & 0o022) === 0), "ROOT");
      return stat;
    };
    let stat = await checkDirectory(parts.length === 0);
    for (let i = 0; i < parts.length; i++) {
      const next = await open(join(fdPath(handle), parts[i]), directoryFlags);
      await handle.close();
      handle = next;
      stat = await checkDirectory(i === parts.length - 1);
    }
    const result = { path: value, handle, stat };
    handle = undefined;
    return result;
  } catch (error) {
    if (error instanceof RunnerError) throw error;
    return fail("ROOT");
  } finally { await handle?.close(); }
}
async function recheckRoot(root: HeldRoot, destination: boolean): Promise<void> {
  const current = await checkedRoot(root.path, destination);
  try { check(sameInode(root.stat, current.stat), "ROOT_CHANGED"); }
  finally { await current.handle.close(); }
}
function checkOwner(stat: Stats): void {
  check(stat.uid === process.getuid!() || stat.uid === 0, "OWNER");
  if (!stat.isSymbolicLink()) check((stat.mode & 0o7022) === 0, "MODE");
}
async function streamFile(
  handle: FileHandle, expected: Stats, limits: DependencyBundleLimits,
  signal: AbortSignal, target?: FileHandle,
): Promise<{ bytes: number; sha256: string }> {
  check(expected.isFile() && expected.nlink === 1, "FILE");
  checkOwner(expected);
  integer(expected.size, limits.file_bytes);
  const digest = createHash("sha256");
  const buffer = Buffer.alloc(128 * 1024);
  let total = 0;
  while (total < expected.size) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, expected.size - total), total);
    check(bytesRead > 0, "CHANGED");
    const chunk = buffer.subarray(0, bytesRead);
    digest.update(chunk);
    if (target) {
      let written = 0;
      while (written < bytesRead) {
        const result = await target.write(chunk, written, bytesRead - written, total + written);
        check(result.bytesWritten > 0, "WRITE");
        written += result.bytesWritten;
      }
    }
    total += bytesRead;
  }
  const extra = await handle.read(buffer, 0, 1, total);
  check(extra.bytesRead === 0 && sameStat(expected, await handle.stat()), "CHANGED");
  signal.throwIfAborted();
  return { bytes: total, sha256: "sha256:" + digest.digest("hex") };
}
async function inventory(
  root: FileHandle, limits: DependencyBundleLimits, signal: AbortSignal,
  installed: boolean, destination?: FileHandle,
): Promise<{ entries: DependencyBundleEntry[]; identities: Map<string, Stats> }> {
  const entries: DependencyBundleEntry[] = [];
  const identities = new Map<string, Stats>();
  const totals = { files: 0, directories: 0, symlinks: 0, bytes: 0 };
  const deferredLinks: { path: string; target: string }[] = [];
  let metadataBytes = 0;
  let pendingEntries = 0;
  const nextEntry = (type: DependencyBundleEntry["type"]) => {
    check(entries.length < limits.entries &&
      (type === "file" ? totals.files < limits.files :
        type === "directory" ? totals.directories < limits.directories :
          totals.symlinks < limits.symlinks), "LIMIT");
  };
  const add = (entry: DependencyBundleEntry, stat: Stats) => {
    nextEntry(entry.type);
    metadataBytes += Buffer.byteLength(canonical(entry)) + 1;
    check(metadataBytes <= limits.metadata_bytes, "METADATA_LIMIT");
    entries.push(entry);
    identities.set(entry.path, stat);
    if (entry.type === "directory") totals.directories++;
    if (entry.type === "symlink") totals.symlinks++;
    if (entry.type === "file") { totals.files++; totals.bytes += entry.bytes; }
    check(entries.length <= limits.entries && totals.files <= limits.files && totals.directories <= limits.directories &&
      totals.symlinks <= limits.symlinks && Number.isSafeInteger(totals.bytes) && totals.bytes <= limits.total_bytes, "LIMIT");
  };
  const visit = async (directory: FileHandle, path: string): Promise<void> => {
    signal.throwIfAborted();
    const before = await directory.stat();
    checkOwner(before);
    check(before.isDirectory() && (!installed || (before.mode & 0o7777) === 0o500), "MODE");
    add({ path, type: "directory", mode: "0500" }, before);
    const names: string[] = [];
    const listing = await opendir(fdPath(directory), { encoding: "latin1", bufferSize: 32 });
    try {
      for (;;) {
        signal.throwIfAborted();
        const entry = await listing.read();
        if (entry === null) break;
        check(entries.length + pendingEntries < limits.entries, "LIMIT");
        names.push(utf8(Buffer.from(entry.name, "latin1")));
        pendingEntries++;
      }
    } finally { await listing.close(); }
    names.sort(comparePaths);
    for (const name of names) {
      signal.throwIfAborted();
      pendingEntries--;
      const child = path === "" ? name : path + "/" + name;
      pathValue(child, limits);
      const source = join(fdPath(directory), name);
      const stat = await lstat(source);
      checkOwner(stat);
      if (stat.isDirectory()) {
        nextEntry("directory");
        const next = await open(source, directoryFlags);
        try {
          check(sameStat(stat, await next.stat()), "CHANGED");
          if (destination) await mkdir(join(fdPath(destination), child), { mode: 0o700 });
          await visit(next, child);
          check(sameInode(stat, await lstat(source)), "CHANGED");
        } finally { await next.close(); }
      } else if (stat.isFile()) {
        nextEntry("file");
        check(stat.nlink === 1, "HARDLINK");
        check(!installed || [0o400, 0o500].includes(stat.mode & 0o7777), "MODE");
        integer(stat.size, limits.file_bytes);
        check(totals.bytes + stat.size <= limits.total_bytes, "LIMIT");
        const input = await open(source, fileFlags);
        let output: FileHandle | undefined;
        try {
          check(sameStat(stat, await input.stat()), "CHANGED");
          if (destination) output = await open(join(fdPath(destination), child),
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          const facts = await streamFile(input, stat, limits, signal, output);
          const mode = stat.mode & 0o111 ? "0500" : "0400";
          if (output) { await output.chmod(parseInt(mode, 8)); await output.sync(); }
          check(sameStat(stat, await lstat(source)), "CHANGED");
          add({ path: child, type: "file", mode, ...facts }, stat);
        } finally { await output?.close(); await input.close(); }
      } else if (stat.isSymbolicLink()) {
        nextEntry("symlink");
        check(stat.nlink === 1, "HARDLINK");
        const target = targetValue(utf8(await readlink(source, { encoding: "buffer" })), limits);
        check(sameStat(stat, await lstat(source)), "CHANGED");
        add({ path: child, type: "symlink", target }, stat);
        deferredLinks.push({ path: child, target });
      } else fail("SPECIAL_FILE");
    }
    check(sameStat(before, await directory.stat()), "CHANGED");
  };
  await visit(root, "");
  entries.sort((a, b) => comparePaths(a.path, b.path));
  validateEntries(entries, limits);
  if (destination) {
    for (const link of deferredLinks) {
      signal.throwIfAborted();
      await symlink(link.target, join(fdPath(destination), link.path));
    }
    for (const entry of [...entries].reverse()) {
      if (entry.type !== "directory") continue;
      signal.throwIfAborted();
      const directory = await open(entry.path ? join(fdPath(destination), entry.path) : fdPath(destination),
        entry.path ? directoryFlags : constants.O_RDONLY | constants.O_DIRECTORY);
      try { await directory.chmod(0o500); await directory.sync(); }
      finally { await directory.close(); }
    }
  }
  return { entries, identities };
}

export async function snapshotDependencyBundle(options: {
  sourceRoot: string;
  destinationParent: string;
  specification: DependencyBundleSpecification;
  signal: AbortSignal;
  limits?: Partial<DependencyBundleLimits>;
}): Promise<DependencyBundleSnapshot> {
  const { signal } = options;
  signal.throwIfAborted();
  const limits = limitsFor(options.limits);
  check(limits.entries >= 3 && limits.directories >= 3, "LIMIT");
  const bindings = specification(options.specification);
  const source = await checkedRoot(options.sourceRoot, false);
  let parent: HeldRoot | undefined;
  let wrapper: FileHandle | undefined;
  let payload: FileHandle | undefined;
  try {
    parent = await checkedRoot(options.destinationParent, true);
    check(!sameInode(source.stat, parent.stat) &&
      !parent.path.startsWith(source.path + "/") && !source.path.startsWith(parent.path + "/"), "OVERLAP");
    const id = randomUUID();
    const stage = ".slop-bundle-stage-" + id;
    const published = "slop-bundle-" + id;
    await mkdir(join(fdPath(parent.handle), stage), { mode: 0o700 });
    wrapper = await open(join(fdPath(parent.handle), stage), directoryFlags);
    await mkdir(join(fdPath(wrapper), "payload"), { mode: 0o700 });
    payload = await open(join(fdPath(wrapper), "payload"), directoryFlags);
    const { entries } = await inventory(source.handle, limits, signal, false, payload);
    const facts = validateEntries(entries, limits);
    const manifestBytes = Buffer.from(canonical({ schema_version: DEPENDENCY_BUNDLE_SCHEMA, bindings, ...facts }));
    const manifest = parseDependencyBundleManifest(manifestBytes, limits);
    const manifestFile = await open(join(fdPath(wrapper), "manifest.json"),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try { await manifestFile.writeFile(manifestBytes); await manifestFile.chmod(0o400); await manifestFile.sync(); }
    finally { await manifestFile.close(); }
    await recheckRoot(source, false);
    await recheckRoot(parent, true);
    signal.throwIfAborted();
    await wrapper.chmod(0o500);
    await wrapper.sync();
    await rename(join(fdPath(parent.handle), stage), join(fdPath(parent.handle), published));
    await parent.handle.sync();
    signal.throwIfAborted();
    const directory = join(parent.path, published);
    return Object.freeze({ directory, bundle_root: join(directory, "payload"),
      manifest_path: join(directory, "manifest.json"), manifest_hash: sha256(manifestBytes),
      manifest, execution_admitted: false as const });
  } finally {
    await payload?.close();
    await wrapper?.close();
    await parent?.handle.close();
    await source.handle.close();
  }
}
function bindManifest(
  raw: RunnerJobManifest, bundle: DependencyBundleManifest, manifestHash: string,
  expected: InstalledDependencyBundleReference,
): RunnerJobManifest {
  const manifest = parseRunnerJobManifest(raw);
  assert(manifest.manifest_hash === sha256(canonical(runnerManifestBody(manifest))), "SLOP_CASH_BUNDLE_JOB_HASH");
  check(expected !== null && typeof expected === "object", "BINDING");
  const value = closed(expected, ["dependency_manifest_hash", "source_tree", "source_inventory_sha256", "toolchain_hash", "image_digest",
    ...(Object.hasOwn(expected, "platform") ? ["platform"] : [])]);
  const bindings = bundle.bindings;
  if (value.platform !== undefined) closed(value.platform, ["os", "architecture", "abi"]);
  check(hash(value.dependency_manifest_hash) === manifestHash && manifest.execution.dependency_manifest_hash === manifestHash &&
    rawHash(value.source_tree, 40) === bindings.source_tree &&
    rawHash(value.source_inventory_sha256, 64) === bindings.source_inventory_sha256 &&
    hash(value.toolchain_hash) === bindings.toolchain_hash && hash(value.image_digest) === bindings.image_digest &&
    bindings.source_commit === manifest.source.receipt.repository.commit &&
    bindings.source_tree === manifest.source.receipt.repository.tree &&
    bindings.source_inventory_sha256 === manifest.source.receipt.source.files_manifest_sha256 &&
    bindings.toolchain_hash === manifest.execution.toolchain_hash && bindings.image_digest === manifest.execution.image_digest &&
    canonical(bindings.command) === canonical(manifest.execution.command) &&
    (value.platform === undefined || canonical(value.platform) === canonical(bindings.platform)), "BINDING");
  return manifest;
}
export function assertVerifiedDependencyBundle(
  raw: RunnerJobManifest, value: unknown,
): asserts value is VerifiedDependencyBundle {
  const manifest = parseRunnerJobManifest(raw);
  const state = value !== null && typeof value === "object" ? verifiedBundles.get(value) : undefined;
  check(state?.open && state.jobHash === manifest.manifest_hash &&
    manifest.manifest_hash === sha256(canonical(runnerManifestBody(manifest))), "UNVERIFIED");
}
export async function verifyInstalledDependencyBundle(options: {
  manifest: RunnerJobManifest;
  bundleRoot: string;
  manifestBytes: Uint8Array;
  expected: InstalledDependencyBundleReference;
  signal: AbortSignal;
  limits?: Partial<DependencyBundleLimits>;
}): Promise<VerifiedDependencyBundle> {
  options.signal.throwIfAborted();
  const limits = limitsFor(options.limits);
  check(options.manifestBytes instanceof Uint8Array && options.manifestBytes.byteLength > 0 &&
    options.manifestBytes.byteLength <= limits.metadata_bytes, "METADATA_LIMIT");
  const bytes = Buffer.from(options.manifestBytes);
  const bundle = parseDependencyBundleManifest(bytes, limits);
  const manifestHash = sha256(bytes);
  const job = bindManifest(options.manifest, bundle, manifestHash, options.expected);
  const root = await checkedRoot(options.bundleRoot, false);
  let transferred = false;
  try {
    const actual = await inventory(root.handle, limits, options.signal, true);
    check(canonical(actual.entries) === canonical(bundle.entries), "CONTENT");
    await recheckRoot(root, false);
    options.signal.throwIfAborted();
    const state = { jobHash: job.manifest_hash, open: true };
    const result: VerifiedDependencyBundle = Object.freeze({
      [bundleBrand]: true as const,
      bundle_root: root.path,
      rootfs: join(fdPath(root.handle), "rootfs"),
      checkout: join(fdPath(root.handle), "checkout"),
      manifest_hash: manifestHash,
      manifest: bundle,
      execution_admitted: false as const,
      async openDirectory(kind: "rootfs" | "checkout") {
        check(state.open && (kind === "rootfs" || kind === "checkout"), "CLOSED");
        const handle = await open(join(fdPath(root.handle), kind), directoryFlags);
        try { check(sameInode(actual.identities.get(kind)!, await handle.stat()), "ROOT_CHANGED"); }
        catch (error) { await handle.close(); throw error; }
        return handle;
      },
      async reverify(signal: AbortSignal) {
        check(state.open, "CLOSED");
        signal.throwIfAborted();
        await recheckRoot(root, false);
        const fresh = await inventory(root.handle, limits, signal, true);
        check(canonical(fresh.entries) === canonical(bundle.entries), "CONTENT");
        for (const kind of ["rootfs", "checkout"])
          check(sameInode(actual.identities.get(kind)!, fresh.identities.get(kind)!), "ROOT_CHANGED");
        await recheckRoot(root, false);
        signal.throwIfAborted();
      },
      async close() { if (state.open) { state.open = false; await root.handle.close(); } },
    });
    verifiedBundles.set(result, state);
    transferred = true;
    return result;
  } finally { if (!transferred) await root.handle.close(); }
}
