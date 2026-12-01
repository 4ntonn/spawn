import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import fs, { constants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { canonicalRepositoryData as canonical, acquisitionReceiptBody } from "../src/contracts.ts";
import { verifyRepositoryArchive } from "../src/acquisition.ts";
import { verifyPreparedSource } from "../src/source-materializer.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import { parseRunnerFinalUsage } from "../src/runner-resources.ts";
import { supervisorHash } from "../src/supervisor-protocol.ts";
import { createLinuxSupervisorExecutor, inspectLinuxSupervisorEnvironment } from "../src/linux-supervisor-executor.ts";
import { fixture, h } from "./supervisor-fixture.mjs";

const signal = new AbortController().signal;
const hash = (value) => "sha256:" + createHash("sha256").update(value).digest("hex");
let directory, launcher, retentionHarness, original, source, verified, qualification;

async function command(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    let stdout = "", stderr = "";
    child.stdout?.on("data", (bytes) => { stdout += bytes; });
    child.stderr?.on("data", (bytes) => { stderr += bytes; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

before(async () => {
  directory = await mkdtemp(join(await realpath(homedir()), "slop-linux-tests-"));
  await chmod(directory, 0o700);
  launcher = join(directory, "slop-cash-launcher");
  const compiled = await command("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
    "-fstack-protector-strong", "-D_FORTIFY_SOURCE=2", "native/slop-cash-launcher.c", "-o", launcher]);
  assert.equal(compiled.code, 0, compiled.stderr);
  const harnessSource = join(directory, "retention-harness.c");
  retentionHarness = join(directory, "retention-harness");
  await writeFile(harnessSource, `
#define main isolated_launcher_main
#include ${JSON.stringify(await realpath("native/slop-cash-launcher.c"))}
#undef main
int main(int argc, char **argv) {
  if (argc != 5) fail("HARNESS_ARGUMENTS");
  require_directory(JOB_FD);
  struct retained_stream streams[2] = { open_retained_stream("output.bin"), open_retained_stream("log.bin") };
  for (int i = 0; i < 2; i++) {
    int input = open(argv[1 + i], O_RDONLY | O_NOFOLLOW);
    if (input < 0) fail("HARNESS_INPUT");
    unsigned long long limit = !strcmp(argv[3 + i], "0") ? 0 : number(argv[3 + i]);
    unsigned char bytes[113];
    ssize_t count;
    while ((count = read(input, bytes, sizeof bytes)) > 0)
      retain_stream_bytes(&streams[i], bytes, (size_t)count, limit);
    if (count < 0 || close(input)) fail("HARNESS_READ");
  }
  retain_result("completed", 0, 1492, 712, 4096, &streams[0], &streams[1]);
  return 0;
}
`, { mode: 0o600 });
  const harnessBuild = await command("cc", ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
    "-fstack-protector-strong", "-D_FORTIFY_SOURCE=2", harnessSource, "-o", retentionHarness]);
  assert.equal(harnessBuild.code, 0, harnessBuild.stderr);
  assert(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH && process.env.SLOP_CASH_SOURCE_TREE_PATH,
    "Pinned real source archive and tree are required; no synthetic repository substitutes.");
  const archive = await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH);
  assert.equal(hash(archive), "sha256:ce7b41f37ecb04e02b3f200ca96ef44541a87cb5259d3150ddec0090e6061057");
  const facts = verifyRepositoryArchive({ archive,
    tree: JSON.parse(await readFile(process.env.SLOP_CASH_SOURCE_TREE_PATH, "utf8")),
    transport: "controlled_exact_archive" });
  source = { archive, files_manifest: Buffer.from(canonical(facts.files)) };
  const f = await fixture();
  const { files: _, ...receiptFacts } = facts;
  f.manifest.source.receipt = { ...f.manifest.source.receipt, ...receiptFacts, source: { ...facts.source, retained: true } };
  qualification = f.qualification;
  qualification.kind = "production";
  qualification.resource_profile.qualification = "production_e02";
  qualification.execution.command = ["scripts/validate.sh"];
  qualification.execution.resource_profile_hash = await runnerHash(qualification.resource_profile);
  const { qualification_hash: __, ...body } = qualification;
  qualification.qualification_hash = await runnerHash(body);
  f.manifest.execution = { ...qualification.execution, qualification_hash: qualification.qualification_hash };
  f.manifest.source.receipt.receipt_hash = await runnerHash(acquisitionReceiptBody(f.manifest.source.receipt));
  f.manifest.manifest_hash = await runnerHash(runnerManifestBody(f.manifest));
  original = { manifest: f.manifest, runtime_id: "native-test-original" };
  verified = verifyPreparedSource(original.manifest, source);
});

after(async () => { await rm(directory, { recursive: true, force: true }); });

async function options(t, override = {}) {
  const stateDirectory = await mkdtemp(join(directory, "state-"));
  await chmod(stateDirectory, 0o700);
  const calls = { bundle: 0, qualification: 0 };
  const value = {
    stateDirectory, cgroupRoot: join(directory, "missing-cgroup"),
    launcherPath: launcher, launcherHash: hash(await readFile(launcher)),
    bubblewrapPath: "/usr/bin/bwrap", bubblewrapHash: hash(await readFile("/usr/bin/bwrap")),
    verifyInstalledBundle: async () => { calls.bundle++; throw new Error("Unexpected bundle invocation"); },
    verifyInstalledQualification: async () => { calls.qualification++; return false; }, now: () => 1000,
    ...override,
  };
  const executor = await createLinuxSupervisorExecutor(value);
  t.after(() => executor.close());
  return { executor, calls, value, stateDirectory };
}

test("environment inspection reports missing cgroups without granting isolation or execution", async () => {
  const result = await inspectLinuxSupervisorEnvironment(join(directory, "absent"));
  assert.equal(result.execution_admitted, false);
  assert.equal(result.isolation_qualified, false);
  assert.equal(result.cpu_wall_enforcement, "watchdog_threshold_with_possible_overshoot");
  assert.deepEqual(result.checks[1], {
    control: "delegated_cgroup_v2_cpu_memory_pids", available: false,
    reason: "SLOP_CASH_LINUX_CGROUP_UNAVAILABLE",
  });
});

test("a directory containing cgroup-looking files cannot pass the kernel filesystem check", async () => {
  const fake = await mkdtemp(join(directory, "fake-cgroup-"));
  for (const file of ["cgroup.controllers", "cgroup.subtree_control"])
    await writeFile(join(fake, file), "cpu memory pids\n");
  const result = await inspectLinuxSupervisorEnvironment(fake);
  assert.equal(result.checks[1].available, false);
  assert.equal(result.checks[1].reason, "SLOP_CASH_LINUX_CGROUP_V2");
});

test("native helper rejects a fake cgroup before any workload can run", async () => {
  const fake = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  const never = join(directory, "must-not-run");
  try {
    const result = await command(launcher, ["--run", "1000", "1000", "1000", "1000", "1048576", "1048576", "8",
      String(process.pid), "--", "/bin/sh", "-c", "touch '" + never + "'"],
    { stdio: ["ignore", "pipe", "pipe", fake.fd, fake.fd, fake.fd, fake.fd] });
    assert.equal(result.code, 125);
    assert.equal(result.stderr, "SLOP_CASH_LINUX_CGROUP_V2\n");
    assert(!(await readdir(directory)).includes("must-not-run"));
  } finally { await fake.close(); }
});

test("chmod-only read-only directories do not satisfy filesystem immutability", async () => {
  const payload = await mkdtemp(join(directory, "payload-"));
  await chmod(payload, 0o500);
  const handle = await open(payload, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    const result = await command(launcher, ["--check-readonly"],
      { stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", handle.fd, handle.fd] });
    assert.equal(result.code, 125);
    assert.equal(result.stderr, "SLOP_CASH_LINUX_BUNDLE_WRITABLE\n");
  } finally { await handle.close(); await chmod(payload, 0o700); }
});

test("native preparation fails on missing kernel controls before installed-bundle callbacks", async (t) => {
  const f = await options(t);
  await assert.rejects(f.executor.prepare(original, verified, qualification, signal), /ENOENT/);
  assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
  assert.deepEqual(await readdir(f.stateDirectory), []);
});

test("production labels and cloned source handles cannot manufacture execution authority", async (t) => {
  const f = await options(t);
  await assert.rejects(f.executor.prepare(original, { ...verified }, qualification, signal), /SLOP_CASH_SOURCE_UNVERIFIED/);
  const synthetic = structuredClone(qualification);
  synthetic.kind = "injected_test";
  await assert.rejects(f.executor.prepare(original, verified, synthetic, signal), /SLOP_CASH_LINUX_UNQUALIFIED/);
  await assert.rejects(f.executor.start(original, {}, signal), /SLOP_CASH_LINUX_PREPARED/);
  assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
  assert.deepEqual(await readdir(f.stateDirectory), []);
});

test("installed qualification cannot admit an unsupported repository command", async (t) => {
  const f = await options(t);
  const changed = structuredClone(original), q = structuredClone(qualification);
  q.execution.command = ["/bin/sh", "-c", "exit 0"];
  const { qualification_hash: _, ...body } = q;
  q.qualification_hash = await runnerHash(body);
  changed.manifest.execution = { ...q.execution, qualification_hash: q.qualification_hash };
  changed.manifest.manifest_hash = await runnerHash(runnerManifestBody(changed.manifest));
  const sourceForCommand = verifyPreparedSource(changed.manifest, source);
  await assert.rejects(f.executor.prepare(changed, sourceForCommand, q, signal), /SLOP_CASH_PREPARATION_COMMAND_UNSUPPORTED/);
  assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
});

test("inspection, cancellation and measurements of a missing original never prepare or launch", async (t) => {
  const f = await options(t);
  assert.equal(await f.executor.inspect(original, signal), null);
  assert.equal(await f.executor.cancel(original, signal), null);
  assert.equal(await f.executor.readMeasurements(original, signal), null);
  assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
  assert.deepEqual(await readdir(f.stateDirectory), []);
});

test("private state rejects permissive directories and symlinked directory components", async () => {
  const f = { stateDirectory: directory, cgroupRoot: directory, launcherPath: launcher,
    launcherHash: h, bubblewrapPath: "/usr/bin/bwrap", bubblewrapHash: h,
    verifyInstalledBundle: async () => {}, verifyInstalledQualification: async () => false };
  const permissive = await mkdtemp(join(directory, "permissive-"));
  await chmod(permissive, 0o755);
  await assert.rejects(createLinuxSupervisorExecutor({ ...f, stateDirectory: permissive }), /SLOP_CASH_LINUX_STATE_PRIVATE/);
  const link = join(directory, "symlinked-state");
  await symlink(permissive, link);
  await assert.rejects(createLinuxSupervisorExecutor({ ...f, stateDirectory: link }), /SLOP_CASH_LINUX_PATH_AUTHORITY/);
});

async function installNativeRecordFixture(stateDirectory) {
  const name = "native_" + supervisorHash(original).slice(7), job = join(stateDirectory, name);
  await mkdir(job, { mode: 0o700 });
  const identity = { version: 1, original_hash: supervisorHash(original), runtime_id: original.runtime_id,
    manifest_hash: original.manifest.manifest_hash, boot_id: "00000000-0000-0000-0000-000000000000",
    cgroup_name: name, cgroup_device: "0", cgroup_inode: "0", profile: qualification.resource_profile };
  const output = Buffer.from("trusted retained-record fixture"), logs = Buffer.from("fixture diagnostics");
  const termination = { version: 2, reason: "completed", exit_code: 0, wall_micros: 1492, cpu_micros: 712,
    memory_peak_bytes: 4096, output_bytes: output.length, log_bytes: logs.length,
    output_hash: hash(output), log_hash: hash(logs),
    output_dropped_bytes: 0, log_dropped_bytes: 0, process_tree_empty: true };
  for (const [name, value] of [["identity.json", canonical(identity)], ["termination.json", JSON.stringify(termination)],
    ["output.bin", output], ["log.bin", logs]]) await writeFile(join(job, name), value, { mode: 0o600 });
  return { job, output, logs, termination };
}

test("retained-record fixture reopens without a runtime and remains ineligible for billing", async (t) => {
  const f = await options(t);
  const saved = await installNativeRecordFixture(f.stateDirectory);
  const observation = await f.executor.inspect(original, signal);
  assert.equal(observation.state, "succeeded");
  assert.deepEqual(observation.output, saved.output);
  assert.deepEqual(observation.logs, saved.logs);
  assert.equal(observation.termination.process_tree_empty, true);
  assert.equal(Object.hasOwn(observation.termination, "meter_final"), false);
  const measures = await f.executor.readMeasurements(original, signal);
  assert.equal(measures.cpu_micros, "712");
  assert.equal(measures.memory_peak_bytes, "4096");
  assert.equal(measures.complete_original_provider_bill, false);
  assert.equal(measures.settlement_eligible, false);
  assert.throws(() => parseRunnerFinalUsage(measures));
  const reopened = await createLinuxSupervisorExecutor(f.value);
  try { assert.deepEqual(await reopened.inspect(original, signal), observation); }
  finally { await reopened.close(); }
  assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
});

test("truncated retained output cannot become a successful observation", async (t) => {
  const f = await options(t), saved = await installNativeRecordFixture(f.stateDirectory);
  await writeFile(join(saved.job, "output.bin"), "truncated", { mode: 0o600 });
  await assert.rejects(f.executor.inspect(original, signal), /SLOP_CASH_LINUX_ARTIFACT/);
  assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
});

for (const stream of ["output", "log"]) {
  test(`equal-length ${stream} corruption rejects observation and measurements`, async (t) => {
    const f = await options(t), saved = await installNativeRecordFixture(f.stateDirectory);
    const changed = Buffer.from(stream === "output" ? saved.output : saved.logs);
    changed[0] ^= 1;
    await writeFile(join(saved.job, stream + ".bin"), changed, { mode: 0o600 });
    await assert.rejects(f.executor.inspect(original, signal), /SLOP_CASH_LINUX_ARTIFACT_HASH/);
    await assert.rejects(f.executor.readMeasurements(original, signal), /SLOP_CASH_LINUX_ARTIFACT_HASH/);
    assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
  });
}

test("native termination rejects malformed reasons and missing or malformed producer hashes", async (t) => {
  const f = await options(t), saved = await installNativeRecordFixture(f.stateDirectory);
  const invalid = [
    ...[["completed"], { reason: "completed" }, null, true, 0, "unknown"].map((reason) => ({ ...saved.termination, reason })),
    { ...saved.termination, version: 1 },
  ];
  for (const key of ["output_hash", "log_hash"]) {
    const missing = { ...saved.termination }; delete missing[key]; invalid.push(missing);
    for (const value of [null, [saved.termination[key]], "sha256:" + "A".repeat(64), "a".repeat(64), "sha256:00"])
      invalid.push({ ...saved.termination, [key]: value });
  }
  for (const record of invalid) {
    await writeFile(join(saved.job, "termination.json"), JSON.stringify(record), { mode: 0o600 });
    await assert.rejects(f.executor.inspect(original, signal));
    await assert.rejects(f.executor.readMeasurements(original, signal));
  }
});

test("C producer commits hashes of the exact retained bytes, including empty and bounded streams", async () => {
  const vectors = [
    { bytes: Buffer.alloc(0), expected: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
    { bytes: Buffer.from("abc"), expected: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" },
    { bytes: Buffer.alloc(1_000_000, 0x61), expected: "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0" },
    ...[55, 56, 63, 64, 65, 119, 120, 127, 128, 129, 8193].map((length) => ({
      bytes: Buffer.from(Array.from({ length }, (_, i) => i % 256)),
    })),
    { bytes: Buffer.from("retain this prefix and drop the suffix"), limit: 18 },
    { bytes: Buffer.from("entirely dropped"), limit: 0 },
  ];
  for (const vector of vectors) {
    const root = await mkdtemp(join(directory, "producer-")), job = join(root, "job");
    await mkdir(job, { mode: 0o700 });
    const outputInput = join(root, "output-input"), logInput = join(root, "log-input");
    const logs = Buffer.from(vector.bytes).reverse();
    await writeFile(outputInput, vector.bytes); await writeFile(logInput, logs);
    const handle = await open(job, constants.O_RDONLY | constants.O_DIRECTORY);
    const limit = vector.limit ?? vector.bytes.length;
    try {
      const result = await command(retentionHarness, [outputInput, logInput, String(limit), String(limit)],
        { stdio: ["ignore", "pipe", "pipe", "ignore", handle.fd] });
      assert.equal(result.code, 0, result.stderr);
    } finally { await handle.close(); }
    const record = JSON.parse(await readFile(join(job, "termination.json"), "utf8"));
    assert.equal(record.version, 2);
    for (const [name, input] of [["output", vector.bytes], ["log", logs]]) {
      const retained = await readFile(join(job, name + ".bin"));
      assert.deepEqual(retained, input.subarray(0, limit));
      assert.equal(record[name + "_hash"], hash(retained));
      assert.equal(record[name + "_bytes"], retained.length);
      assert.equal(record[name + "_dropped_bytes"], input.length - retained.length);
    }
    if (vector.expected) assert.equal(record.output_hash, "sha256:" + vector.expected);
    assert.deepEqual((await readdir(job)).sort(), ["log.bin", "output.bin", "termination.json"]);
  }
});

async function withDispatchFixture(t, request, afterClaim, exercise) {
  let clock = 1000;
  const controller = new AbortController();
  const f = await options(t, { now: () => clock, verifyInstalledQualification: async () => true });
  const jobPath = await mkdtemp(join(f.stateDirectory, "dispatch-fixture-"));
  const job = await open(jobPath, constants.O_RDONLY | constants.O_DIRECTORY);
  const capability = Object.freeze({}), launches = [];
  const state = { original: request, qualification, closed: false, started: false, job,
    cgroup: job, root: job, checkout: job, launcher: job, bubblewrap: job,
    bundle: { reverify: async () => {} } };
  const get = WeakMap.prototype.get, fsync = fs.fsyncSync;
  t.mock.method(WeakMap.prototype, "get", function (key) {
    return key === capability ? state : get.call(this, key);
  });
  t.mock.method(childProcess, "spawn", (file, args) => {
    assert.equal(file, "/proc/self/fd/8");
    const child = new EventEmitter();
    child.stderr = new EventEmitter(); child.unref = () => {};
    if (args[0] === "--probe") queueMicrotask(() => child.emit("exit", 0));
    else { assert.equal(args[0], "--run"); launches.push(args); }
    return child;
  });
  t.mock.method(fs, "fsyncSync", (fd) => {
    fsync(fd);
    if (fd === job.fd) afterClaim({ setNow: (value) => { clock = value; }, jobPath, controller });
  });
  syncBuiltinESMExports();
  try {
    const start = () => f.executor.start(request, capability, controller.signal, async (launch) => launch());
    await exercise({ start, state, launches, jobPath });
  } finally {
    t.mock.restoreAll(); syncBuiltinESMExports(); await job.close();
  }
}

test("fixture preflight cannot spawn after real claim persistence crosses dispatch expiry", async (t) => {
  await withDispatchFixture(t, original, ({ setNow }) => setNow(original.manifest.lease.dispatch_deadline_ms),
    async ({ start, state, launches, jobPath }) => {
      await assert.rejects(start(), /SLOP_CASH_LINUX_UNQUALIFIED/);
      assert.deepEqual(launches, []); assert.equal(state.started, true);
      const claim = JSON.parse(await readFile(join(jobPath, "launch.claim"), "utf8"));
      assert.equal(claim.original_hash, supervisorHash(original));
      assert.equal(claim.at_ms, 1000);
      await assert.rejects(start(), /SLOP_CASH_LINUX_PREPARED/);
      assert.deepEqual(launches, []);
    });
});

test("fixture preflight recomputes the wall allowance after real claim persistence", async (t) => {
  const request = structuredClone(original);
  request.manifest.lease.dispatch_deadline_ms = 1900;
  request.manifest.lease.finish_deadline_ms = 2000;
  request.manifest.manifest_hash = await runnerHash(runnerManifestBody(request.manifest));
  await withDispatchFixture(t, request, ({ setNow }) => setNow(1700), async ({ start, launches }) => {
    assert.equal((await start()).state, "submitted");
    assert.equal(launches.length, 1);
    assert.equal(launches[0][2], "300");
  });
});

for (const interruption of ["cancel", "abort"]) {
  test(`fixture preflight refuses ${interruption} observed after real claim persistence`, async (t) => {
    await withDispatchFixture(t, original, ({ jobPath, controller }) => {
      if (interruption === "cancel") fs.writeFileSync(join(jobPath, "cancel"), "1", { mode: 0o600 });
      else controller.abort(new Error("abort after claim"));
    }, async ({ start, state, launches, jobPath }) => {
      await assert.rejects(start(), interruption === "cancel" ? /SLOP_CASH_LINUX_CANCELLED/ : /abort after claim/);
      assert.deepEqual(launches, []); assert.equal(state.started, true);
      assert.equal(JSON.parse(await readFile(join(jobPath, "launch.claim"), "utf8")).original_hash, supervisorHash(original));
    });
  });
}

test("interrupted launch fixture stays unknown and cancellation cannot start a replacement", async (t) => {
  const f = await options(t), saved = await installNativeRecordFixture(f.stateDirectory);
  await rm(join(saved.job, "termination.json"));
  await writeFile(join(saved.job, "launch.claim"), "retained fixture intent", { mode: 0o600 });
  assert.equal(await f.executor.inspect(original, signal), null);
  assert.equal(await f.executor.cancel(original, signal), null);
  assert.equal(await f.executor.inspect(original, signal), null);
  assert.equal(await readFile(join(saved.job, "cancel"), "utf8"), "1");
  assert.deepEqual(f.calls, { bundle: 0, qualification: 0 });
});

test("image recipe rejects missing or mutable base references without building", async () => {
  const missing = await command(process.execPath, ["native/build-supervisor-image.mjs"]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /usage:/);
  const unpinned = await command(process.execPath, ["native/build-supervisor-image.mjs", "--check", "node:24", "local/supervisor:test"]);
  assert.equal(unpinned.code, 1);
  assert.equal(unpinned.stderr, "SLOP_CASH_IMAGE_PIN_REQUIRED\n");
  const configured = await command(process.execPath, ["native/build-supervisor-image.mjs", "--check",
    "registry.example/approved-base@sha256:" + "a".repeat(64), "local/supervisor:test"]);
  assert.equal(configured.code, 0, configured.stderr);
  const plan = JSON.parse(configured.stdout);
  assert.equal(plan.image_built, false);
  assert.equal(plan.image_id, null);
  assert.equal(plan.approved_base_evidence_verified, false);
  assert.equal(plan.execution_qualified, false);
  assert.equal(plan.dependency_bundle, "external_readonly_mount");
  assert.equal(plan.build_network, "none");
});
