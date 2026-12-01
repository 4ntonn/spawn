import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { verifyRepositoryArchive } from "../src/acquisition.ts";
import { canonicalRepositoryData as canonical, acquisitionReceiptBody } from "../src/contracts.ts";
import { runnerManifestBody } from "../src/runner-contracts.ts";
import { openSupervisorHost } from "../src/supervisor-host.ts";
import { createSupervisorHostHandler } from "../src/supervisor-host-http.ts";
import { listenSupervisorHostHTTP } from "../src/supervisor-host-listener.ts";
import { createSupervisorRuntime, createSupervisorRunnerService } from "../src/supervisor-runtime.ts";
import { openSupervisorEvidenceStore } from "../src/supervisor-evidence.ts";
import {
  SUPERVISOR_PROTOCOL, SUPERVISOR_EXECUTION_PROTOCOL, SUPERVISOR_BILLING,
  parseSupervisorObservation, parseSupervisorTermination, signSupervisor,
  supervisorHash, supervisorScope, verifySupervisor,
} from "../src/supervisor-protocol.ts";
import { fixture, h, signal } from "./supervisor-fixture.mjs";

const parents = [];
const client = generateKeyPairSync("ed25519"), control = generateKeyPairSync("ed25519"), billing = generateKeyPairSync("ed25519");
const output = Buffer.from('{"ok":true}');
let source, base;
async function directory() {
  const value = await mkdtemp(join(homedir(), "slop-supervisor-host-"));
  await chmod(value, 0o700);
  parents.push(value);
  return value;
}
before(async () => {
  assert(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH && process.env.SLOP_CASH_SOURCE_TREE_PATH,
    "Full retained archive and tree are required; executor, authorization, and qualification remain explicit fixtures.");
  const archive = await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH);
  const facts = verifyRepositoryArchive({
    archive, tree: JSON.parse(await readFile(process.env.SLOP_CASH_SOURCE_TREE_PATH, "utf8")),
    transport: "controlled_exact_archive",
  });
  source = { archive, files_manifest: Buffer.from(canonical(facts.files)) };
  base = await fixture();
  const { files: _, ...receipt } = facts;
  base.manifest.source.receipt = {
    ...base.manifest.source.receipt, ...receipt, source: { ...facts.source, retained: true },
  };
  base.manifest.source.receipt.receipt_hash = supervisorHash(acquisitionReceiptBody(base.manifest.source.receipt));
  base.manifest.manifest_hash = supervisorHash(runnerManifestBody(base.manifest));
});
after(async () => { for (const parent of parents) await rm(parent, { recursive: true, force: true }); });

function observed(runtime_id, state = "running") {
  const terminal = ["succeeded", "failed", "cancelled"].includes(state);
  return {
    runtime_id, state, output: state === "succeeded" ? output : null, logs: null,
    termination: terminal ? { runtime_id, evidence_id: "tree-empty", process_tree_empty: true } : null,
  };
}
function productionFixture(f) {
  f.qualification.kind = "production";
  f.qualification.resource_profile.qualification = "production_e02";
  f.qualification.execution.resource_profile_hash = supervisorHash(f.qualification.resource_profile);
  const { qualification_hash: _, ...body } = f.qualification;
  f.qualification.qualification_hash = supervisorHash(body);
  f.manifest.execution = { ...f.qualification.execution, qualification_hash: f.qualification.qualification_hash };
  f.manifest.manifest_hash = supervisorHash(runnerManifestBody(f.manifest));
}
async function harness(t, overrides = {}) {
  const f = structuredClone(base);
  const state = { prepares: 0, discards: 0, starts: 0, inspections: 0, cancellations: 0, current: null, now: 1000 };
  const executor = {
    async discard() { state.discards++; },
    async prepare(original, verified, qualification, childSignal) {
      state.prepares++;
      assert.equal(verified.files.length, 10717);
      assert.equal(verified.manifest_hash, original.manifest.manifest_hash);
      assert.deepEqual(qualification, f.qualification);
      childSignal.throwIfAborted();
      return { runtime_id: original.runtime_id };
    },
    async start(original, prepared, childSignal, dispatch) {
      return dispatch(() => {
        state.starts++;
        assert.equal(prepared.runtime_id, original.runtime_id);
        childSignal.throwIfAborted();
        state.current = observed(original.runtime_id);
        return state.current;
      });
    },
    async inspect(original) {
      state.inspections++;
      assert(!state.current || original.runtime_id === state.current.runtime_id);
      return state.current;
    },
    async cancel(original) {
      state.cancellations++;
      state.current = observed(original.runtime_id, "cancelled");
      return state.current;
    },
  };
  const parent = await directory();
  const options = {
    stateDirectory: join(parent, "host"), hostIdentityHash: h, executor,
    installedQualification: f.qualification, authorize: async () => {},
    freshEnabled: () => true, allowInjectedTest: true, now: () => state.now,
    ...overrides,
  };
  let host = openSupervisorHost(options);
  t.after(() => host.close());
  return { ...f, state, executor, parent, options,
    get host() { return host; },
    reopen(changes = {}) { host.close(); host = openSupervisorHost({ ...options, ...changes }); return host; },
  };
}
function httpOptions(f, host = f.host) {
  const scope = supervisorScope(f.manifest, h);
  return {
    host, origin: "https://supervisor.invalid",
    clients: [{ ...scope, key_id: "client", public_key: client.publicKey }],
    controlKey: { key_id: "control", private_key: control.privateKey },
    billingKey: { key_id: "billing", private_key: billing.privateKey },
    authenticate: async () => true,
  };
}
function signedRequest(f, action, input = null) {
  const contents = { manifest: f.manifest, input };
  const payload = {
    version: SUPERVISOR_EXECUTION_PROTOCOL, key_id: "client", nonce: "b".repeat(64),
    origin: "https://supervisor.invalid", method: "POST", path: "/v2/isolated-runner/" + action,
    scope: supervisorScope(f.manifest, h), body_hash: supervisorHash(contents), body: contents,
  };
  return signSupervisor(payload, client.privateKey);
}
function request(envelope, changes = {}) {
  return new Request(envelope.payload.origin + envelope.payload.path, {
    method: "POST", headers: { "content-type": "application/json" },
    body: canonical(envelope), ...changes,
  });
}
function runtimeOptions(f, transport, retainEvidence = async () => {}) {
  const scope = supervisorScope(f.manifest, h);
  return {
    protocol: SUPERVISOR_EXECUTION_PROTOCOL, origin: "https://supervisor.invalid",
    hostIdentityHash: h, clientKeyId: "client", clientPrivateKey: client.privateKey,
    retainedTrust: [
      { ...scope, key_id: "control", purpose: "control", public_key: control.publicKey },
      { ...scope, key_id: "billing", purpose: "original_billing", public_key: billing.publicKey },
    ],
    installedEvidence: { ...scope, evidence_hash: h, valid_until_ms: 10000, billing_scheme: SUPERVISOR_BILLING },
    verifyInstalledEvidence: async () => true, retainEvidence, deadlineMs: 60000,
    now: () => f.state.now, testTransport: transport,
  };
}

test("v2 execution termination cannot assert a final bill or be accepted as v1 termination", () => {
  const value = observed("original", "failed");
  assert.equal(parseSupervisorObservation(value, base.manifest, SUPERVISOR_EXECUTION_PROTOCOL).termination.process_tree_empty, true);
  assert.throws(() => parseSupervisorObservation(value, base.manifest), /TERMINATION|INVALID/);
  assert.throws(() => parseSupervisorTermination(value.termination, "original"));
  assert.throws(() => parseSupervisorObservation({ ...value, termination: { ...value.termination, meter_final: true } }, base.manifest, SUPERVISOR_EXECUTION_PROTOCOL));
  assert.throws(() => parseSupervisorObservation(value, base.manifest, "future"), /VERSION/);
});

test("durably claims one runtime before preparation and duplicate submit only inspects it", async (t) => {
  const f = await harness(t);
  const first = await f.host.submit(f.manifest, source, f.qualification, signal);
  const second = await f.host.submit(f.manifest, source, f.qualification, signal);
  assert.equal(first.value.runtime_id, second.value.runtime_id);
  assert.equal(f.state.prepares, 1);
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.discards, 1);
  assert.equal(f.state.inspections, 1);
  assert.deepEqual(await f.host.usage(f.manifest, signal), { status: "unknown", value: null });
});

test("lost start acknowledgement and missing executor retain the original claim after reopen", async (t) => {
  const f = await harness(t);
  f.executor.start = async (original, prepared, childSignal, dispatch) => {
    await dispatch(() => {
      f.state.starts++;
      f.state.current = observed(original.runtime_id);
      return f.state.current;
    });
    throw new Error("lost start acknowledgement");
  };
  await assert.rejects(f.host.submit(f.manifest, source, f.qualification, signal), /lost start/);
  const runtime = f.state.current.runtime_id;
  f.state.current = null;
  f.reopen();
  const inspected = await f.host.inspect(f.manifest, signal);
  assert.equal(inspected.status, "observed");
  assert.equal(inspected.value.state, "submitted");
  assert.equal(inspected.value.runtime_id, runtime);
  await f.host.submit(f.manifest, source, f.qualification, signal);
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.prepares, 1);
});

test("SIGKILL after the durable dispatch claim cannot cause a replacement execution", async (t) => {
  const f = await harness(t);
  f.host.close();
  const configPath = join(f.parent, "crash.json");
  const inventory = join(f.parent, "inventory.json");
  await writeFile(inventory, source.files_manifest, { mode: 0o600 });
  await writeFile(configPath, canonical({
    directory: f.options.stateDirectory, host: h, manifest: f.manifest,
    qualification: f.qualification, archive: process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH, inventory,
  }), { mode: 0o600 });
  const child = spawn(process.execPath, [new URL("./supervisor-host-child.mjs", import.meta.url).pathname, configPath],
    { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const started = await new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("dispatch claim timed out")), 10000);
    child.stdout.on("data", (bytes) => {
      text += bytes;
      if (text.includes("\n")) { clearTimeout(timer); resolve(JSON.parse(text.split("\n")[0])); }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error("child exited " + code)); });
  });
  const stopped = once(child, "exit");
  child.kill("SIGKILL");
  assert.deepEqual(await stopped, [null, "SIGKILL"]);
  f.reopen();
  const recovered = await f.host.inspect(f.manifest, signal);
  assert.equal(recovered.value.runtime_id, started.runtime_id);
  assert.equal(recovered.value.state, "submitted");
  await f.host.submit(f.manifest, source, f.qualification, signal);
  assert.equal(f.state.prepares, 0);
  assert.equal(f.state.starts, 0);
  assert.deepEqual(await f.host.usage(f.manifest, signal), { status: "unknown", value: null });
});

test("cancellation before submission survives reopen and never prepares or starts", async (t) => {
  const f = await harness(t);
  const before = await f.host.cancel(f.manifest, signal);
  assert.equal(before.runtime_id, null);
  f.reopen();
  const late = await f.host.submit(f.manifest, source, f.qualification, signal);
  assert.deepEqual(late, { status: "cancelled_before_start", value: before });
  assert.deepEqual(await f.host.inspect(f.manifest, signal), late);
  assert.equal(f.state.prepares, 0);
  assert.equal(f.state.starts, 0);
  assert.equal(f.state.inspections, 0);
  assert.equal(f.state.cancellations, 0);
});

test("cancellation while preparation awaits is durable before preparation can finish", async (t) => {
  const f = await harness(t);
  let entered, release;
  const ready = new Promise((resolve) => { entered = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  f.executor.prepare = async (original) => {
    f.state.prepares++;
    entered();
    await gate;
    return { runtime_id: original.runtime_id };
  };
  const submitted = f.host.submit(f.manifest, source, f.qualification, signal);
  await ready;
  const tombstone = await f.host.cancel(f.manifest, signal);
  release();
  assert.deepEqual(await submitted, { status: "cancelled_before_start", value: tombstone });
  assert.equal(f.state.starts, 0);
  assert.equal(f.state.cancellations, 0);
  assert.equal(f.state.discards, 1);
  f.reopen();
  assert.equal((await f.host.submit(f.manifest, source, f.qualification, signal)).status, "cancelled_before_start");
});

test("a rejected original or effect rebind cannot poison cancellation of the valid original", async (t) => {
  const f = await harness(t);
  await f.host.submit(f.manifest, source, f.qualification, signal);
  for (const mutate of [
    (m) => { m.scope.work_revision++; },
    (m) => { m.job_id = "another-job"; },
  ]) {
    const rebound = structuredClone(f.manifest);
    mutate(rebound);
    rebound.manifest_hash = supervisorHash(runnerManifestBody(rebound));
    await assert.rejects(f.host.cancel(rebound, signal), /ORIGINAL_CONFLICT/);
    await assert.rejects(f.host.submit(rebound, source, f.qualification, signal), /ORIGINAL_CONFLICT/);
  }
  const tombstone = await f.host.cancel(f.manifest, signal);
  assert.equal(tombstone.runtime_id, f.state.current.runtime_id);
  assert.equal((await f.host.inspect(f.manifest, signal)).value.state, "cancelled");
  assert.equal(f.state.starts, 1);
});

test("expired eligibility after slow preparation prevents dispatch and cannot be retried into a start", async (t) => {
  const f = await harness(t);
  f.executor.prepare = async (original) => {
    f.state.prepares++;
    f.state.now = f.manifest.lease.dispatch_deadline_ms;
    return { runtime_id: original.runtime_id };
  };
  await assert.rejects(f.host.submit(f.manifest, source, f.qualification, signal), /UNQUALIFIED/);
  await f.host.submit(f.manifest, source, f.qualification, signal);
  assert.equal(f.state.prepares, 1);
  assert.equal(f.state.starts, 0);
  assert.equal(f.state.discards, 1);
  assert.equal((await f.host.cancel(f.manifest, signal)).prevents_late_submit, true);
});

test("revocation during either final qualification check prevents the launch", async (t) => {
  for (const blockedCheck of [2, 3]) await t.test("qualification check " + blockedCheck, async (t) => {
    const f = await harness(t);
    productionFixture(f);
    let entered, release, revoked = false, checks = 0;
    const ready = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    f.reopen({
      installedQualification: f.qualification, allowInjectedTest: false,
      verifyInstalledQualification: async () => {
        if (++checks === blockedCheck) { entered(); await gate; }
        return true;
      },
      authorize: async () => { if (revoked) throw new Error("authority revoked"); },
    });
    const submission = f.host.submit(f.manifest, source, f.qualification, signal);
    await ready;
    revoked = true;
    release();
    await assert.rejects(submission, /authority revoked/);
    assert.equal(checks, blockedCheck);
    assert.equal(f.state.starts, 0);
    assert.equal(f.state.discards, 1);
    revoked = false;
    await f.host.submit(f.manifest, source, f.qualification, signal);
    assert.equal(f.state.starts, 0);
    assert.equal(f.state.prepares, 1);
  });
});

test("final dispatch refuses authority, expiry, policy and cancellation changes during executor preflight", async (t) => {
  for (const change of ["authority", "expiry", "disabled", "cancellation"]) await t.test(change, async (t) => {
    const f = await harness(t);
    let entered, release, revoked = false, enabled = true;
    const ready = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    f.reopen({
      freshEnabled: () => enabled,
      authorize: async () => { if (revoked) throw new Error("authority revoked"); },
    });
    f.executor.start = async (original, prepared, childSignal, dispatch) => {
      entered();
      await gate;
      return dispatch(() => { f.state.starts++; return observed(original.runtime_id); });
    };
    const submission = f.host.submit(f.manifest, source, f.qualification, signal);
    await ready;
    if (change === "authority") revoked = true;
    if (change === "expiry") f.state.now = f.manifest.lease.dispatch_deadline_ms;
    if (change === "disabled") enabled = false;
    if (change === "cancellation") await f.host.cancel(f.manifest, signal);
    release();
    await assert.rejects(submission);
    assert.equal(f.state.starts, 0);
    assert.equal(f.state.discards, 1);
    revoked = false;
    await f.host.submit(f.manifest, source, f.qualification, signal);
    assert.equal(f.state.starts, 0);
    assert.equal(f.state.prepares, 1);
  });
});

test("the final dispatcher admits only one synchronous launch", async (t) => {
  const f = await harness(t);
  f.executor.start = async (original, prepared, childSignal, dispatch) => {
    const launch = () => { f.state.starts++; return observed(original.runtime_id); };
    const first = dispatch(launch);
    await assert.rejects(dispatch(launch), /DISPATCH/);
    return first;
  };
  assert.equal((await f.host.submit(f.manifest, source, f.qualification, signal)).value.state, "running");
  assert.equal(f.state.starts, 1);
  assert.equal(f.state.discards, 1);
});

test("a dispatcher retained after start returns cannot launch work", async (t) => {
  const f = await harness(t);
  let retained;
  f.executor.start = async (original, prepared, childSignal, dispatch) => { retained = dispatch; return null; };
  assert.equal((await f.host.submit(f.manifest, source, f.qualification, signal)).value.state, "submitted");
  await assert.rejects(retained(() => { f.state.starts++; return observed("late"); }), /DISPATCH/);
  assert.equal(f.state.starts, 0);
  assert.equal(f.state.discards, 1);
});

test("an executor cannot acknowledge a launch without final admission", async (t) => {
  const f = await harness(t);
  f.executor.start = async (original) => observed(original.runtime_id);
  await assert.rejects(f.host.submit(f.manifest, source, f.qualification, signal), /DISPATCH/);
  assert.equal((await f.host.inspect(f.manifest, signal)).value.state, "submitted");
  assert.equal(f.state.starts, 0);
  assert.equal(f.state.discards, 1);
});

test("full source verification rejects corruption before the executor sees a prepared capability", async (t) => {
  const f = await harness(t);
  const corrupt = { archive: Buffer.from(source.archive), files_manifest: source.files_manifest };
  corrupt.archive[corrupt.archive.length - 1] ^= 1;
  await assert.rejects(f.host.submit(f.manifest, corrupt, f.qualification, signal));
  assert.equal(f.state.prepares, 0);
  assert.equal(f.state.starts, 0);
  await f.host.submit(f.manifest, source, f.qualification, signal);
  assert.equal(f.state.starts, 0);
});

test("a successful result and its bytes survive complete executor replacement and journal reopen", async (t) => {
  const f = await harness(t);
  f.executor.start = async (original, prepared, childSignal, dispatch) => dispatch(() => {
    f.state.starts++;
    return observed(original.runtime_id, "succeeded");
  });
  const result = await f.host.submit(f.manifest, source, f.qualification, signal);
  const never = async () => { throw new Error("retained results must not consult the executor"); };
  f.reopen({ executor: { prepare: never, start: never, inspect: never, cancel: never } });
  const recovered = await f.host.inspect(f.manifest, signal);
  assert.deepEqual(recovered, result);
  const bytes = await f.host.artifact(f.manifest, {
    runtime_id: result.value.runtime_id, token: result.value.output.token,
  }, signal);
  assert.deepEqual(Buffer.from(bytes.base64, "base64"), output);
  assert.deepEqual(await f.host.usage(f.manifest, signal), { status: "unknown", value: null });
  await f.host.cancel(f.manifest, signal);
  assert.deepEqual(await f.host.inspect(f.manifest, signal), result);
});

test("the host refuses fabricated qualification, uncontrolled test qualification, and missing production verifier", async (t) => {
  const f = await harness(t);
  await assert.rejects(f.host.submit(f.manifest, source, { ...f.qualification, evidence_hash: supervisorHash("other") }, signal), /UNQUALIFIED/);
  assert.equal(f.state.prepares, 0);
  f.reopen({ allowInjectedTest: false });
  await assert.rejects(f.host.submit(f.manifest, source, f.qualification, signal), /UNQUALIFIED/);
  const production = structuredClone(f.qualification);
  production.kind = "production";
  production.resource_profile.qualification = "production_e02";
  production.execution.resource_profile_hash = supervisorHash(production.resource_profile);
  const { qualification_hash: _, ...body } = production;
  production.qualification_hash = supervisorHash(body);
  const manifest = structuredClone(f.manifest);
  manifest.execution = { ...production.execution, qualification_hash: production.qualification_hash };
  manifest.manifest_hash = supervisorHash(runnerManifestBody(manifest));
  f.reopen({ installedQualification: production, allowInjectedTest: false });
  await assert.rejects(f.host.submit(manifest, source, production, signal), /UNQUALIFIED/);
  assert.equal(f.state.starts, 0);
});

test("exclusive journal ownership and the installed host identity survive reopen", async (t) => {
  const f = await harness(t);
  assert.throws(() => openSupervisorHost(f.options), /locked/);
  f.host.close();
  assert.throws(() => openSupervisorHost({ ...f.options, hostIdentityHash: supervisorHash("different host") }), /IDENTITY/);
  f.reopen();
  assert.equal((await f.host.inspect(f.manifest, signal)).status, "absent");
});

test("private signed handler rejects unauthenticated, forged, rebound, noncanonical, and downgraded requests", async (t) => {
  const f = await harness(t);
  const handle = createSupervisorHostHandler(httpOptions(f));
  const valid = signedRequest(f, "inspect");
  assert.equal((await handle(request(valid))).status, 200);
  const privateOnly = createSupervisorHostHandler({ ...httpOptions(f), authenticate: async () => false });
  assert.equal((await privateOnly(request(valid))).status, 401);
  for (const mutation of [
    (x) => { x.payload.scope.effect_key = supervisorHash("wrong"); },
    (x) => { x.signature = "A".repeat(86) + "=="; },
    (x) => { x.payload.body.input = {}; },
    (x) => { x.payload.version = SUPERVISOR_PROTOCOL; },
  ]) {
    const changed = structuredClone(valid); mutation(changed);
    assert.equal((await handle(request(changed))).status, 409);
  }
  const downgraded = structuredClone(valid.payload);
  downgraded.version = SUPERVISOR_PROTOCOL;
  assert.equal((await handle(request(signSupervisor(downgraded, client.privateKey)))).status, 409);
  assert.equal((await handle(request(valid, { body: JSON.stringify(valid, null, 2) }))).status, 409);
  assert.equal(f.state.prepares, 0);
  assert.equal(f.state.starts, 0);
});

test("v2 runtime accepts a retained cancellation tombstone and keeps original billing unknown", async (t) => {
  const f = await harness(t);
  const handle = createSupervisorHostHandler(httpOptions(f));
  const runtime = createSupervisorRuntime(runtimeOptions(f, (url, init) => handle(new Request(url, init))));
  await runtime.cancel(f.manifest, signal);
  assert.equal(await runtime.inspect(f.manifest, signal), null);
  assert.equal(await runtime.readUsage(f.manifest, signal), null);
  await assert.rejects(runtime.submit(f.manifest, source, signal, f.qualification), /CANCELLED_BEFORE_START/);
  assert.equal(f.state.starts, 0);
});

test("full-source signed HTTP recovery reopens host, runner, and evidence stores without another execution", async (t) => {
  const f = await harness(t);
  f.executor.start = async (original, prepared, childSignal, dispatch) => dispatch(() => {
    f.state.starts++;
    return observed(original.runtime_id, "succeeded");
  });
  const evidenceOptions = { directory: join(f.parent, "evidence"), maxRecordBytes: 1024 * 1024,
    maxTotalBytes: 16 * 1024 * 1024, maxRecords: 100, maxDatabasePages: 8192 };
  let evidence = openSupervisorEvidenceStore(evidenceOptions);
  let listener = await listenSupervisorHostHTTP(httpOptions(f));
  let lose = true;
  const transport = async (url, init) => {
    const response = await fetch(listener.origin + new URL(url).pathname, init);
    const bytes = await response.arrayBuffer();
    if (lose && url.endsWith("/submit")) { lose = false; throw new Error("lost HTTP acknowledgement"); }
    return new Response(bytes, { status: response.status, headers: response.headers });
  };
  const serviceOptions = () => ({
    stateDirectory: join(f.parent, "runner"),
    supervisor: runtimeOptions(f, transport, evidence.retainEvidence),
    readPreparedSource: async () => source, authorize: async () => {}, freshEnabled: () => true,
    qualification: f.qualification, allowInjectedTest: true, now: () => f.state.now,
  });
  let runner = await createSupervisorRunnerService(serviceOptions());
  t.after(async () => { runner.close(); evidence.close(); await listener.close(); });
  await assert.rejects(runner.submitRunnerJob(f.manifest, signal));
  assert.equal(f.state.starts, 1);
  runner.close(); evidence.close(); await listener.close();
  const never = async () => { throw new Error("the original executor is gone"); };
  f.reopen({ executor: { prepare: never, start: never, inspect: never, cancel: never } });
  evidence = openSupervisorEvidenceStore(evidenceOptions);
  listener = await listenSupervisorHostHTTP(httpOptions(f));
  runner = await createSupervisorRunnerService(serviceOptions());
  const receipt = await runner.reconcileRunnerJob(f.manifest, signal);
  assert.equal(receipt.state, "succeeded");
  assert.equal(receipt.output_bytes, output.length);
  assert.equal(f.state.starts, 1);
  await assert.rejects(runner.readFinalBill(f.manifest, signal), /SLOP_CASH_RUNNER_BILL_UNKNOWN/);
  const entries = evidence.list(supervisorScope(f.manifest, h), { limit: 100 }).entries;
  assert(entries.length >= 3);
  for (const item of entries) {
    const record = evidence.read(supervisorScope(f.manifest, h), item.request_hash);
    assert.equal(record.request.version, SUPERVISOR_EXECUTION_PROTOCOL);
    assert(record.request.path.startsWith("/v2/isolated-runner/"));
    assert.equal(JSON.parse(record.response).payload.version, SUPERVISOR_EXECUTION_PROTOCOL);
  }
});

test("startup entrypoint loads an explicit installer, denies unauthenticated requests, and stops on SIGTERM", async (t) => {
  const f = await harness(t);
  const modulePath = join(f.parent, "installation.mjs");
  const hostModule = new URL("../src/supervisor-host.ts", import.meta.url).href;
  const fixtureData = canonical({ manifest: f.manifest, qualification: f.qualification });
  await writeFile(join(f.parent, "fixture.json"), fixtureData, { mode: 0o600 });
  await writeFile(modulePath, `import {generateKeyPairSync} from 'node:crypto';\nimport {readFile} from 'node:fs/promises';\nimport {openSupervisorHost} from ${JSON.stringify(hostModule)};\nexport async function createSupervisorHostInstallation(){\nconst f=JSON.parse(await readFile(new URL('./fixture.json',import.meta.url),'utf8'));\nconst keys=[generateKeyPairSync('ed25519'),generateKeyPairSync('ed25519')];\nconst no=async()=>{throw new Error('no execution installed')};\nreturn {host:openSupervisorHost({stateDirectory:${JSON.stringify(join(f.parent, "entry-host"))},hostIdentityHash:${JSON.stringify(h)},executor:{prepare:no,start:no,inspect:no,cancel:no},installedQualification:null,authorize:no,freshEnabled:()=>false}),origin:'https://supervisor.invalid',clients:[],controlKey:{key_id:'control',private_key:keys[0].privateKey},billingKey:{key_id:'billing',private_key:keys[1].privateKey},authenticate:async()=>false};\n}\n`, { mode: 0o600 });
  const child = spawn(process.execPath, [new URL("../src/supervisor-host-main.ts", import.meta.url).pathname, modulePath], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let text = "";
  const announcement = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("startup timed out")), 10000);
    child.stdout.on("data", (bytes) => {
      text += bytes;
      if (text.includes("\n")) { clearTimeout(timer); resolve(JSON.parse(text.split("\n")[0])); }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error("startup exited " + code)); });
  });
  assert.equal(announcement.protocol, SUPERVISOR_EXECUTION_PROTOCOL);
  const response = await fetch(announcement.origin + "/v2/isolated-runner/inspect", { method: "POST", body: "{}" });
  assert.equal(response.status, 401);
  child.kill("SIGTERM");
  const [code, stopped] = await once(child, "exit");
  assert.equal(code, 0);
  assert.equal(stopped, null);
});
