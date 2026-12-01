import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, closeSync, fsyncSync, lstatSync, openSync, writeSync } from "node:fs";
import {
  lstat, mkdir, open, readFile, statfs,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, join, parse, resolve } from "node:path";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import {
  closed, parseRunnerJobManifest, runnerAssert, runnerHashString,
  runnerManifestBody, type RunnerJobManifest,
} from "./runner-contracts.ts";
import { parseRunnerResourceProfile, type RunnerResourceProfile } from "./runner-resources.ts";
import type { RunnerQualification } from "./runner-service.ts";
import { assertVerifiedPreparedSource, type VerifiedPreparedSource } from "./source-materializer.ts";
import { buildExecutionPreparationPlanFromVerified } from "./execution-preparation.ts";
import { assertVerifiedDependencyBundle, type VerifiedDependencyBundle } from "./dependency-bundle.ts";
import { supervisorHash, supervisorToken } from "./supervisor-protocol.ts";
import type {
  SupervisorExecutionOriginal, SupervisorExecutor, SupervisorExecutorObservation,
} from "./supervisor-host-contract.ts";

const PREFIX = "SLOP_CASH_LINUX_";
const CGROUP2_MAGIC = 0x63677270;
const MAX_ARTIFACT = 16 * 1024 * 1024;
const MAX_DURATION = 24 * 60 * 60 * 1000;
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const byteHash = (value: Uint8Array | string) => "sha256:" + createHash("sha256").update(value).digest("hex");
const descriptorPath = (value: FileHandle) => "/proc/self/fd/" + value.fd;
const requiredControllers = ["cpu", "memory", "pids"];

function check(value: unknown, code: string): asserts value {
  runnerAssert(value, PREFIX + code);
}

function originalValue(raw: SupervisorExecutionOriginal): SupervisorExecutionOriginal {
  const manifest = parseRunnerJobManifest(raw.manifest);
  check(manifest.manifest_hash === supervisorHash(runnerManifestBody(manifest)), "MANIFEST");
  return { manifest, runtime_id: supervisorToken(raw.runtime_id) };
}

function originalKey(original: SupervisorExecutionOriginal) {
  return "native_" + supervisorHash(original).slice(7);
}

async function trustedPath(path: string, privateLeaf = false): Promise<void> {
  check(isAbsolute(path) && resolve(path) === path, "PATH");
  const root = parse(path).root;
  let current = root;
  for (const part of ["", ...path.slice(root.length).split("/").filter(Boolean)]) {
    if (part) current = join(current, part);
    const value = await lstat(current);
    check(value.isDirectory() && !value.isSymbolicLink() &&
      (value.uid === 0 || value.uid === process.getuid?.()) &&
      (value.mode & 0o022) === 0, "PATH_AUTHORITY");
    if (privateLeaf && current === path)
      check(value.uid === process.getuid?.() && (value.mode & 0o777) === 0o700, "STATE_PRIVATE");
  }
}

async function regularFile(directory: FileHandle, name: string, maximum: number): Promise<Buffer | null> {
  let handle: FileHandle;
  try { handle = await open(join(descriptorPath(directory), name), fileFlags); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const before = await handle.stat();
    check(before.isFile() && before.nlink === 1 && before.uid === process.getuid?.() &&
      (before.mode & 0o077) === 0 && before.size <= maximum, "STATE_FILE");
    const bytes = await handle.readFile();
    const after = await handle.stat();
    check(bytes.length === before.size && after.size === before.size &&
      before.ino === after.ino && before.dev === after.dev &&
      before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, "STATE_CHANGED");
    return bytes;
  } finally { await handle.close(); }
}

function retainExclusive(directory: FileHandle, name: string, bytes: string): boolean {
  let fd: number;
  try {
    fd = openSync(join(descriptorPath(directory), name),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    const value = Buffer.from(bytes);
    let written = 0;
    while (written < value.length) written += writeSync(fd, value, written, value.length - written);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  fsyncSync(directory.fd);
  return true;
}

async function pinnedExecutable(path: string, expected: string): Promise<FileHandle> {
  runnerHashString(expected);
  check(isAbsolute(path) && resolve(path) === path, "EXECUTABLE");
  await trustedPath(parse(path).dir);
  const handle = await open(path, fileFlags);
  try {
    const before = await handle.stat();
    check(before.isFile() && before.nlink === 1 && before.size > 0 && before.size <= 32 * 1024 * 1024 &&
      (before.uid === 0 || before.uid === process.getuid?.()) &&
      (before.mode & 0o7022) === 0 && (before.mode & 0o111) !== 0, "EXECUTABLE");
    const bytes = await handle.readFile();
    const after = await handle.stat();
    check(byteHash(bytes) === expected && before.size === after.size &&
      before.ino === after.ino && before.dev === after.dev &&
      before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs, "EXECUTABLE_HASH");
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function bootIdentity(): Promise<string> {
  const value = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
  check(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value), "BOOT_IDENTITY");
  return value;
}

async function cgroupParent(path: string): Promise<FileHandle> {
  check(process.platform === "linux", "PLATFORM");
  await trustedPath(path);
  const handle = await open(path, directoryFlags);
  try {
    check((await statfs(descriptorPath(handle))).type === CGROUP2_MAGIC, "CGROUP_V2");
    for (const name of ["cgroup.controllers", "cgroup.subtree_control"]) {
      const available = (await readFile(join(descriptorPath(handle), name), "utf8")).trim().split(/\s+/);
      check(requiredControllers.every((item) => available.includes(item)), "CGROUP_CONTROLLERS");
    }
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

export async function inspectLinuxSupervisorEnvironment(cgroupRoot: string) {
  const checks: { control: string; available: boolean; reason?: string }[] = [];
  checks.push({ control: "linux", available: process.platform === "linux" });
  try {
    const handle = await cgroupParent(cgroupRoot);
    await handle.close();
    checks.push({ control: "delegated_cgroup_v2_cpu_memory_pids", available: true });
  } catch (error) {
    const reason = error instanceof Error && /^SLOP_CASH_LINUX_[A-Z0-9_]+$/.test(error.message)
      ? error.message : "SLOP_CASH_LINUX_CGROUP_UNAVAILABLE";
    checks.push({ control: "delegated_cgroup_v2_cpu_memory_pids", available: false, reason });
  }
  return Object.freeze({
    schema_version: "spawn.slop-cash.linux-environment-inspection.v1" as const,
    checks: Object.freeze(checks),
    execution_admitted: false as const,
    isolation_qualified: false as const,
    cpu_wall_enforcement: "watchdog_threshold_with_possible_overshoot" as const,
  });
}

interface NativeIdentity {
  version: 1;
  original_hash: string;
  runtime_id: string;
  manifest_hash: string;
  boot_id: string;
  cgroup_name: string;
  cgroup_device: string;
  cgroup_inode: string;
  profile: RunnerResourceProfile;
}

interface NativeTermination {
  version: 2;
  reason: "completed" | "cancelled" | "supervisor_lost" | "cpu_limit" | "wall_limit" | "output_limit" | "log_limit";
  exit_code: number;
  wall_micros: number;
  cpu_micros: number;
  memory_peak_bytes: number;
  output_bytes: number;
  log_bytes: number;
  output_hash: string;
  log_hash: string;
  output_dropped_bytes: number;
  log_dropped_bytes: number;
  process_tree_empty: true;
}

function terminationValue(bytes: Buffer): NativeTermination {
  const value = closed(JSON.parse(bytes.toString("utf8")), [
    "version", "reason", "exit_code", "wall_micros", "cpu_micros", "memory_peak_bytes",
    "output_bytes", "log_bytes", "output_hash", "log_hash",
    "output_dropped_bytes", "log_dropped_bytes", "process_tree_empty",
  ]);
  const reason = value.reason;
  check(value.version === 2 && value.process_tree_empty === true &&
    (reason === "completed" || reason === "cancelled" || reason === "supervisor_lost" ||
      reason === "cpu_limit" || reason === "wall_limit" || reason === "output_limit" || reason === "log_limit") &&
    typeof value.exit_code === "number" && Number.isSafeInteger(value.exit_code) && value.exit_code >= -1 && value.exit_code <= 255,
  "TERMINATION");
  const count = (item: unknown) => {
    check(typeof item === "number" && Number.isSafeInteger(item) && item >= 0, "TERMINATION");
    return item;
  };
  return {
    version: 2, reason, exit_code: value.exit_code, process_tree_empty: true,
    wall_micros: count(value.wall_micros), cpu_micros: count(value.cpu_micros),
    memory_peak_bytes: count(value.memory_peak_bytes),
    output_bytes: count(value.output_bytes), log_bytes: count(value.log_bytes),
    output_hash: runnerHashString(value.output_hash), log_hash: runnerHashString(value.log_hash),
    output_dropped_bytes: count(value.output_dropped_bytes), log_dropped_bytes: count(value.log_dropped_bytes),
  };
}

function sourceInBundle(source: VerifiedPreparedSource, bundle: VerifiedDependencyBundle): void {
  const entries = new Map(bundle.manifest.entries.map((entry) => [entry.path, entry]));
  for (const item of source.files) {
    const entry = entries.get("checkout/" + item.path);
    if (item.mode === "120000") {
      check(entry?.type === "symlink" &&
        byteHash(entry.target) === "sha256:" + item.sha256 &&
        Buffer.byteLength(entry.target) === item.bytes, "BUNDLE_SOURCE");
    } else {
      check(entry?.type === "file" && entry.sha256 === "sha256:" + item.sha256 &&
        entry.bytes === item.bytes && entry.mode === (item.mode === "100755" ? "0500" : "0400"), "BUNDLE_SOURCE");
    }
  }
  for (const path of source.directories)
    check(entries.get("checkout" + (path ? "/" + path : ""))?.type === "directory", "BUNDLE_SOURCE");
  for (const path of ["rootfs/work", "rootfs/template", "rootfs/proc", "rootfs/dev"])
    check(entries.get(path)?.type === "directory", "ROOTFS_LAYOUT");
  const temporary = entries.get("rootfs/tmp"), variableTemporary = entries.get("rootfs/var/tmp");
  check(temporary?.type === "symlink" && temporary.target === "work/tmp" &&
    variableTemporary?.type === "symlink" && variableTemporary.target === "../work/tmp", "ROOTFS_LAYOUT");
}

function eligible(original: SupervisorExecutionOriginal, qualification: RunnerQualification, now: number) {
  const { manifest } = original;
  const profile = parseRunnerResourceProfile(qualification.resource_profile);
  const { qualification_hash: _, ...execution } = manifest.execution;
  check(qualification.kind === "production" && profile.qualification === "production_e02" &&
    qualification.public_internet === false && qualification.outbound_intercepts === false &&
    qualification.account_identity_hash === manifest.authorization.account_identity_hash &&
    qualification.pricing_identity_hash === manifest.authorization.pricing_identity_hash &&
    qualification.qualification_hash === manifest.execution.qualification_hash &&
    qualification.output_schema_hash === manifest.output.schema_hash &&
    canonical(qualification.execution) === canonical(execution) &&
    supervisorHash(profile) === manifest.execution.resource_profile_hash &&
    profile.account_identity_hash === manifest.authorization.account_identity_hash &&
    supervisorHash(profile.price) === manifest.authorization.pricing_identity_hash &&
    profile.dependency_manifest_hash === manifest.execution.dependency_manifest_hash &&
    profile.image_digest === manifest.execution.image_digest &&
    profile.toolchain_hash === manifest.execution.toolchain_hash &&
    qualification.valid_until_ms > now && profile.expires_at > now &&
    manifest.lease.dispatch_deadline_ms > now && manifest.lease.finish_deadline_ms > now,
  "UNQUALIFIED");
  check(Number.isSafeInteger(now) && profile.max_cpu_millis <= MAX_DURATION &&
    profile.max_wall_millis <= MAX_DURATION && profile.max_processes <= 32768 &&
    profile.max_memory_bytes <= 1024 ** 4 && profile.max_disk_bytes <= 1024 ** 4 &&
    profile.max_output_bytes <= MAX_ARTIFACT && profile.max_log_bytes <= MAX_ARTIFACT &&
    profile.max_output_bytes >= manifest.output.max_output_bytes &&
    profile.max_log_bytes >= manifest.output.max_log_bytes &&
    profile.max_disk_bytes > manifest.output.max_output_bytes + manifest.output.max_log_bytes + 65536,
  "LIMIT");
  return profile;
}

export interface LinuxSupervisorExecutorOptions {
  stateDirectory: string;
  cgroupRoot: string;
  launcherPath: string;
  launcherHash: string;
  bubblewrapPath: string;
  bubblewrapHash: string;
  verifyInstalledBundle(
    original: SupervisorExecutionOriginal, source: VerifiedPreparedSource,
    qualification: RunnerQualification, signal: AbortSignal,
  ): Promise<VerifiedDependencyBundle>;
  verifyInstalledQualification(
    original: SupervisorExecutionOriginal, qualification: RunnerQualification,
    bundle: VerifiedDependencyBundle, signal: AbortSignal,
  ): Promise<boolean>;
  now?: () => number;
}

const preparedBrand: unique symbol = Symbol("prepared Linux execution");
export interface PreparedLinuxExecution { readonly [preparedBrand]: true; }
interface PreparedState {
  original: SupervisorExecutionOriginal;
  qualification: RunnerQualification;
  identity: NativeIdentity;
  bundle: VerifiedDependencyBundle;
  cgroup: FileHandle;
  job: FileHandle;
  root: FileHandle;
  checkout: FileHandle;
  launcher: FileHandle;
  bubblewrap: FileHandle;
  closed: boolean;
  started: boolean;
}

async function helperProbe(state: PreparedState, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((fulfill, reject) => {
    const child = spawn("/proc/self/fd/8", ["--probe"], {
      stdio: ["ignore", "ignore", "pipe", state.cgroup.fd, state.job.fd,
        state.root.fd, state.checkout.fd, state.bubblewrap.fd, state.launcher.fd],
      env: {}, signal, timeout: 5000,
    });
    let message = "";
    child.stderr!.on("data", (bytes: Buffer) => {
      if (message.length < 1024) message += bytes.toString("utf8").slice(0, 1024 - message.length);
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) fulfill();
      else reject(new Error(/^SLOP_CASH_LINUX_[A-Z0-9_]+\n$/.test(message) ? message.trim() : PREFIX + "PREFLIGHT"));
    });
  });
}

export async function createLinuxSupervisorExecutor(options: LinuxSupervisorExecutorOptions) {
  check(process.platform === "linux" && typeof process.getuid === "function", "PLATFORM");
  runnerHashString(options.launcherHash); runnerHashString(options.bubblewrapHash);
  await trustedPath(options.stateDirectory, true);
  const stateRoot = await open(options.stateDirectory, directoryFlags);
  const prepared = new WeakMap<object, PreparedState>();
  const now = options.now ?? Date.now;

  async function jobDirectory(original: SupervisorExecutionOriginal): Promise<FileHandle | null> {
    try { return await open(join(descriptorPath(stateRoot), originalKey(original)), directoryFlags); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  }

  async function identity(original: SupervisorExecutionOriginal, job: FileHandle): Promise<NativeIdentity> {
    const bytes = await regularFile(job, "identity.json", 256 * 1024);
    check(bytes, "IDENTITY");
    const value = closed(JSON.parse(bytes.toString("utf8")), [
      "version", "original_hash", "runtime_id", "manifest_hash", "boot_id", "cgroup_name",
      "cgroup_device", "cgroup_inode", "profile",
    ]);
    check(canonical(value) === bytes.toString("utf8") && value.version === 1 &&
      value.original_hash === supervisorHash(original) && value.runtime_id === original.runtime_id &&
      value.manifest_hash === original.manifest.manifest_hash && value.cgroup_name === originalKey(original) &&
      typeof value.boot_id === "string" && /^[a-f0-9-]{36}$/.test(value.boot_id) &&
      typeof value.cgroup_device === "string" && /^[0-9]+$/.test(value.cgroup_device) &&
      typeof value.cgroup_inode === "string" && /^[0-9]+$/.test(value.cgroup_inode), "IDENTITY");
    const profile = parseRunnerResourceProfile(value.profile);
    check(supervisorHash(profile) === original.manifest.execution.resource_profile_hash, "IDENTITY");
    return value as unknown as NativeIdentity;
  }

  async function retainedTermination(original: SupervisorExecutionOriginal, job: FileHandle, saved: NativeIdentity) {
    const bytes = await regularFile(job, "termination.json", 4096);
    if (!bytes) return null;
    const value = terminationValue(bytes);
    check(value.output_bytes <= original.manifest.output.max_output_bytes &&
      value.log_bytes <= original.manifest.output.max_log_bytes, "ARTIFACT_LIMIT");
    const output = await regularFile(job, "output.bin", original.manifest.output.max_output_bytes);
    const logs = await regularFile(job, "log.bin", original.manifest.output.max_log_bytes);
    check(output && logs && output.length === value.output_bytes && logs.length === value.log_bytes, "ARTIFACT");
    check(byteHash(output) === value.output_hash && byteHash(logs) === value.log_hash, "ARTIFACT_HASH");
    const proof = supervisorHash({ identity: saved, termination: value, output_hash: value.output_hash, log_hash: value.log_hash });
    const observation: SupervisorExecutorObservation = {
      runtime_id: original.runtime_id,
      state: value.reason === "cancelled" ? "cancelled" : value.reason === "completed" && value.exit_code === 0 ? "succeeded" : "failed",
      output, logs,
      termination: { runtime_id: original.runtime_id, evidence_id: "linux_" + proof.slice(7), process_tree_empty: true },
    };
    return { value, observation, proof };
  }

  async function sameCgroup(saved: NativeIdentity): Promise<FileHandle | null> {
    if (saved.boot_id !== await bootIdentity()) return null;
    let handle: FileHandle;
    try { handle = await open(join(options.cgroupRoot, saved.cgroup_name), directoryFlags); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    try {
      const info = await handle.stat();
      check((await statfs(descriptorPath(handle))).type === CGROUP2_MAGIC &&
        info.dev.toString() === saved.cgroup_device && info.ino.toString() === saved.cgroup_inode,
      "CGROUP_IDENTITY");
      return handle;
    } catch (error) { await handle.close(); throw error; }
  }

  async function discard(capability: PreparedLinuxExecution) {
    const value = prepared.get(capability);
    check(value, "PREPARED");
    if (value.closed) return;
    value.closed = true;
    await Promise.allSettled([value.cgroup.close(), value.job.close(), value.root.close(),
      value.checkout.close(), value.launcher.close(), value.bubblewrap.close(), value.bundle.close()]);
  }

  const executor: SupervisorExecutor<PreparedLinuxExecution> = {
    async prepare(raw, source, suppliedQualification, signal) {
      signal.throwIfAborted();
      const original = originalValue(raw);
      assertVerifiedPreparedSource(original.manifest, source);
      const qualification = structuredClone(suppliedQualification);
      const profile = eligible(original, qualification, now());
      await buildExecutionPreparationPlanFromVerified({ manifest: original.manifest, verifiedSource: source });
      const parent = await cgroupParent(options.cgroupRoot);
      const handles: FileHandle[] = [];
      let bundle: VerifiedDependencyBundle | undefined;
      try {
        bundle = await options.verifyInstalledBundle(original, source, qualification, signal);
        assertVerifiedDependencyBundle(original.manifest, bundle);
        sourceInBundle(source, bundle);
        check(await options.verifyInstalledQualification(original, qualification, bundle, signal), "INSTALLED_UNQUALIFIED");
        await bundle.reverify(signal);
        const root = await bundle.openDirectory("rootfs"); handles.push(root);
        const checkout = await bundle.openDirectory("checkout"); handles.push(checkout);
        const launcher = await pinnedExecutable(options.launcherPath, options.launcherHash); handles.push(launcher);
        const bubblewrap = await pinnedExecutable(options.bubblewrapPath, options.bubblewrapHash); handles.push(bubblewrap);
        eligible(original, qualification, now()); signal.throwIfAborted();
        const name = originalKey(original);
        await mkdir(join(descriptorPath(stateRoot), name), { mode: 0o700 });
        fsyncSync(stateRoot.fd);
        const job = await open(join(descriptorPath(stateRoot), name), directoryFlags); handles.push(job);
        await mkdir(join(descriptorPath(parent), name), { mode: 0o700 });
        const cgroup = await open(join(descriptorPath(parent), name), directoryFlags); handles.push(cgroup);
        for (const [name, value] of [
          ["memory.max", String(profile.max_memory_bytes)], ["memory.swap.max", "0"],
          ["memory.oom.group", "1"], ["pids.max", String(profile.max_processes)], ["cpu.max", "100000 100000"],
        ]) {
          const limit = await open(join(descriptorPath(cgroup), name), constants.O_WRONLY | constants.O_NOFOLLOW);
          try { await limit.writeFile(value); } finally { await limit.close(); }
        }
        const info = await cgroup.stat();
        const saved: NativeIdentity = {
          version: 1, original_hash: supervisorHash(original), runtime_id: original.runtime_id,
          manifest_hash: original.manifest.manifest_hash, boot_id: await bootIdentity(),
          cgroup_name: name, cgroup_device: info.dev.toString(), cgroup_inode: info.ino.toString(), profile,
        };
        check(retainExclusive(job, "identity.json", canonical(saved)), "IDENTITY_EXISTS");
        const value: PreparedState = { original, qualification, identity: saved, bundle,
          cgroup, job, root, checkout, launcher, bubblewrap, closed: false, started: false };
        await helperProbe(value, signal);
        const capability = Object.freeze({ [preparedBrand]: true as const });
        prepared.set(capability, value);
        return capability;
      } catch (error) {
        await Promise.allSettled([...handles.map((handle) => handle.close()), ...(bundle ? [bundle.close()] : [])]);
        throw error;
      } finally { await parent.close(); }
    },
    discard,
    async start(raw, capability, signal, admitDispatch) {
      const original = originalValue(raw);
      const value = prepared.get(capability);
      check(value && !value.closed && !value.started &&
        supervisorHash(value.original) === supervisorHash(original), "PREPARED");
      check(typeof admitDispatch === "function", "DISPATCH_GATE");
      signal.throwIfAborted();
      await value.bundle.reverify(signal);
      check(await options.verifyInstalledQualification(original, value.qualification, value.bundle, signal), "INSTALLED_UNQUALIFIED");
      await helperProbe(value, signal);
      return admitDispatch(() => {
        check(!value.closed && !value.started, "PREPARED");
        const checkCancellation = () => {
          let cancelled = false;
          try { lstatSync(join(descriptorPath(value.job), "cancel")); cancelled = true; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          check(!cancelled, "CANCELLED");
          signal.throwIfAborted();
        };
        eligible(original, value.qualification, now());
        checkCancellation();
        check(retainExclusive(value.job, "launch.claim", canonical({ original_hash: supervisorHash(original), at_ms: now() })), "LAUNCH_CLAIMED");
        value.started = true;
        checkCancellation();
        const dispatchTime = now();
        const profile = eligible(original, value.qualification, dispatchTime);
        const allocatedMemoryWall = Number(BigInt(profile.max_memory_mb_millis) * 1048576n / BigInt(profile.max_memory_bytes));
        const wall = Math.min(profile.max_wall_millis, allocatedMemoryWall, original.manifest.lease.finish_deadline_ms - dispatchTime);
        check(Number.isSafeInteger(wall) && wall > 0, "LIMIT");
        const disk = profile.max_disk_bytes - original.manifest.output.max_output_bytes - original.manifest.output.max_log_bytes - 65536;
        const child = spawn("/proc/self/fd/8", ["--run", String(profile.max_cpu_millis), String(wall),
          String(original.manifest.output.max_output_bytes), String(original.manifest.output.max_log_bytes),
          String(disk), String(profile.max_memory_bytes), String(profile.max_processes), String(process.pid),
          "--", ...original.manifest.execution.command], {
          stdio: ["ignore", "ignore", "ignore", value.cgroup.fd, value.job.fd,
            value.root.fd, value.checkout.fd, value.bubblewrap.fd, value.launcher.fd], env: {},
        });
        child.on("error", () => {});
        child.unref();
        return { runtime_id: original.runtime_id, state: "submitted", output: null, logs: null, termination: null };
      });
    },
    async inspect(raw, signal) {
      signal.throwIfAborted();
      const original = originalValue(raw), job = await jobDirectory(original);
      if (!job) return null;
      try {
        const saved = await identity(original, job);
        const terminal = await retainedTermination(original, job, saved);
        if (terminal) return terminal.observation;
        const cgroup = await sameCgroup(saved);
        if (!cgroup) return null;
        try {
          const events = await readFile(join(descriptorPath(cgroup), "cgroup.events"), "utf8");
          if (!/^populated 1$/m.test(events)) return null;
          return { runtime_id: original.runtime_id, state: "running", output: null, logs: null, termination: null };
        } finally { await cgroup.close(); }
      } finally { await job.close(); }
    },
    async cancel(raw, signal) {
      signal.throwIfAborted();
      const original = originalValue(raw), job = await jobDirectory(original);
      if (!job) return null;
      try {
        const saved = await identity(original, job);
        retainExclusive(job, "cancel", "1");
        const terminal = await retainedTermination(original, job, saved);
        if (terminal) return terminal.observation;
        const cgroup = await sameCgroup(saved);
        if (!cgroup) return null;
        try {
          const kill = await open(join(descriptorPath(cgroup), "cgroup.kill"), constants.O_WRONLY | constants.O_NOFOLLOW);
          try { await kill.writeFile("1"); } finally { await kill.close(); }
        } finally { await cgroup.close(); }
        return null;
      } finally { await job.close(); }
    },
  };

  return Object.assign(executor, {
    async readMeasurements(raw: SupervisorExecutionOriginal, signal: AbortSignal) {
      signal.throwIfAborted();
      const original = originalValue(raw), job = await jobDirectory(original);
      if (!job) return null;
      try {
        const saved = await identity(original, job), terminal = await retainedTermination(original, job, saved);
        if (!terminal) return null;
        const value = terminal.value;
        const body = {
          schema_version: "spawn.slop-cash.linux-execution-measurement.v1" as const,
          runtime_id: original.runtime_id, job_id: original.manifest.job_id,
          manifest_hash: original.manifest.manifest_hash,
          resource_profile_hash: original.manifest.execution.resource_profile_hash,
          termination_evidence_hash: terminal.proof,
          cpu_micros: String(value.cpu_micros), wall_micros: String(value.wall_micros),
          memory_peak_bytes: String(value.memory_peak_bytes),
          output_bytes: value.output_bytes, log_bytes: value.log_bytes,
          output_dropped_bytes: value.output_dropped_bytes, log_dropped_bytes: value.log_dropped_bytes,
          reason: value.reason, exit_code: value.exit_code,
          measurement_method: "cgroup_v2_cumulative_cpu_peak_memory_and_monotonic_watchdog" as const,
          cpu_wall_enforcement: "watchdog_threshold_with_possible_overshoot" as const,
          complete_original_provider_bill: false as const, settlement_eligible: false as const,
        };
        return Object.freeze({ ...body, evidence_hash: supervisorHash(body) });
      } finally { await job.close(); }
    },
    async close() { await stateRoot.close(); },
  });
}
