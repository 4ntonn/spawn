import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
  canonicalRepositoryData as canonical,
  acquisitionReceiptBody,
} from "../src/contracts.ts";
import {
  createSupervisorRuntime,
  createSupervisorRunnerService,
} from "../src/supervisor-runtime.ts";
import {
  SUPERVISOR_PROTOCOL,
  SUPERVISOR_BILLING,
  signSupervisor,
  verifySupervisor,
  supervisorHash,
  supervisorByteHash,
} from "../src/supervisor-protocol.ts";
import { runnerManifestBody } from "../src/runner-contracts.ts";
import { runnerUsageCost } from "../src/runner-resources.ts";
import { fixture, h } from "./supervisor-fixture.mjs";
const signal = new AbortController().signal;
const client = generateKeyPairSync("ed25519");
const control = generateKeyPairSync("ed25519");
const billing = generateKeyPairSync("ed25519");
const output = Buffer.from('{"ok":true}');
const running = () => ({
  runtime_id: "runtime-1",
  state: "running",
  output: null,
  logs: null,
  termination: null,
});
const termination = () => ({
  runtime_id: "runtime-1",
  evidence_id: "terminated-1",
  process_tree_empty: true,
  meter_final: true,
});
const artifact = () => ({
  token: "output-1",
  hash: supervisorByteHash(output),
  bytes: output.length,
});
const succeeded = () => ({
  ...running(),
  state: "succeeded",
  output: artifact(),
  termination: termination(),
});
const tombstone = (runtime_id = "runtime-1") => ({
  tombstone_id: "cancel-1",
  durable: true,
  prevents_late_submit: true,
  runtime_id,
});
async function harness(t, overrides = {}, suppliedFixture) {
  const f = suppliedFixture ?? (await fixture());
  const identity = {
    host_identity_hash: h,
    account_identity_hash: h,
    pricing_identity_hash: f.manifest.authorization.pricing_identity_hash,
    qualification_hash: f.manifest.execution.qualification_hash,
  };
  const seen = [],
    evidence = [];
  const state = {
    current: running(),
    mutate: null,
    result: null,
    transport: null,
    lost: false,
    cancelled: false,
  };
  const options = {
    origin: "https://supervisor.invalid",
    hostIdentityHash: h,
    clientKeyId: "client-1",
    clientPrivateKey: client.privateKey,
    retainedTrust: [
      {
        ...identity,
        key_id: "control-1",
        purpose: "control",
        public_key: control.publicKey,
      },
      {
        ...identity,
        key_id: "billing-1",
        purpose: "original_billing",
        public_key: billing.publicKey,
      },
    ],
    installedEvidence: {
      ...identity,
      evidence_hash: h,
      valid_until_ms: 10000,
      billing_scheme: SUPERVISOR_BILLING,
    },
    verifyInstalledEvidence: async () => true,
    retainEvidence: async (record) => {
      evidence.push(record);
    },
    deadlineMs: 200,
    now: () => 1000,
    testTransport: async (url, init) => {
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      const request = JSON.parse(init.body);
      assert.equal(canonical(request), init.body);
      const p = verifySupervisor(request, client.publicKey);
      assert.equal(p.version, SUPERVISOR_PROTOCOL);
      assert.equal(p.method, "POST");
      assert.equal(p.origin + p.path, url);
      assert.equal(p.body_hash, supervisorHash(p.body));
      assert.deepEqual(p.body.manifest, f.manifest);
      seen.push(p);
      const action = p.path.split("/").at(-1);
      if (state.transport) return state.transport(p, init);
      let result;
      if (state.result) result = await state.result(action, p);
      else if (action === "submit") {
        if (state.cancelled)
          result = { status: "cancelled_before_start", value: tombstone(null) };
        else {
          result = { status: "observed", value: state.current };
          if (state.lost) throw new Error("lost submit response");
        }
      } else if (action === "inspect")
        result = state.current
          ? { status: "observed", value: state.current }
          : { status: "absent", value: null };
      else if (action === "cancel") {
        state.cancelled = true;
        result = tombstone();
      } else if (action === "usage")
        result = { status: "unknown", value: null };
      else
        result = {
          runtime_id: "runtime-1",
          ...artifact(),
          base64: output.toString("base64"),
        };
      const payload = {
        version: SUPERVISOR_PROTOCOL,
        key_id: action === "usage" ? "billing-1" : "control-1",
        nonce: p.nonce,
        request_hash: supervisorHash(p),
        scope: p.scope,
        result,
      };
      let envelope = signSupervisor(
        payload,
        action === "usage" ? billing.privateKey : control.privateKey,
      );
      if (state.mutate) envelope = state.mutate(envelope, p);
      return new Response(canonical(envelope), { status: 200 });
    },
    ...overrides,
  };
  const runtime = createSupervisorRuntime(options);
  const directory = await mkdtemp(join(tmpdir(), "supervisor-protocol-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const serviceOptions = {
    stateDirectory: directory,
    supervisor: options,
    readPreparedSource: async () => f.source,
    authorize: async () => {},
    freshEnabled: () => true,
    qualification: f.qualification,
    allowInjectedTest: true,
    now: () => 1000,
  };
  return { ...f, runtime, options, serviceOptions, seen, evidence, state };
}
function bindQualification(prepared) {
  prepared.qualification.execution.resource_profile_hash = supervisorHash(
    prepared.qualification.resource_profile,
  );
  const { qualification_hash: _, ...body } = prepared.qualification;
  prepared.qualification.qualification_hash = supervisorHash(body);
  prepared.manifest.execution = {
    ...prepared.qualification.execution,
    qualification_hash: prepared.qualification.qualification_hash,
  };
  prepared.manifest.manifest_hash = supervisorHash(
    runnerManifestBody(prepared.manifest),
  );
}
async function finalUsage(f) {
  const body = {
    job_id: f.manifest.job_id,
    manifest_hash: f.manifest.manifest_hash,
    runtime_id: "runtime-1",
    receipt_id: "bill-1",
    usage: {
      cpu_millis: 1000,
      wall_millis: 1000,
      memory_mb_millis: 1024000,
      output_bytes: output.length,
      log_bytes: 0,
    },
    complete_original_provider_bill: true,
  };
  return {
    status: "final",
    value: {
      billing_scheme: SUPERVISOR_BILLING,
      profile: f.qualification.resource_profile,
      meter: { ...body, evidence_hash: supervisorHash(body) },
      termination: termination(),
      actual_cost_micro_usd: "6",
      complete_original_cost: true,
      immutable_original: true,
    },
  };
}
test("protocol/control: signed requests bind original, deterministic scopes and unique nonces", async (t) => {
  const f = await harness(t);
  await f.runtime.submit(f.manifest, f.source, signal, f.qualification);
  await f.runtime.inspect(f.manifest, signal);
  assert.deepEqual(f.seen[0].scope, f.seen[1].scope);
  assert.notEqual(f.seen[0].nonce, f.seen[1].nonce);
  assert.equal(f.seen[0].scope.manifest_hash, f.manifest.manifest_hash);
  assert.equal(f.evidence.length, 2);
});
test("protocol/control: lost submit response and signed absence never submit a replacement across restart", async (t) => {
  const f = await harness(t);
  let service = await createSupervisorRunnerService(f.serviceOptions);
  f.state.lost = true;
  await assert.rejects(
    service.submitRunnerJob(f.manifest, signal),
    /lost submit/,
  );
  service.close();
  f.state.current = null;
  service = await createSupervisorRunnerService({
    ...f.serviceOptions,
    freshEnabled: () => false,
    qualification: null,
    supervisor: { ...f.options, installedEvidence: null },
  });
  try {
    assert.equal(
      (await service.submitRunnerJob(f.manifest, signal)).state,
      "submitted",
    );
    await assert.rejects(
      service.readFinalBill(f.manifest, signal),
      /BILL_UNKNOWN/,
    );
    assert.equal(f.seen.filter((x) => x.path.endsWith("submit")).length, 1);
  } finally {
    service.close();
  }
});
test("protocol/control: cancellation acknowledges a durable tombstone, late submit is fenced, never claims termination", async (t) => {
  const f = await harness(t);
  f.state.result = async (action) =>
    action === "cancel"
      ? tombstone(null)
      : { status: "cancelled_before_start", value: tombstone(null) };
  await f.runtime.cancel(f.manifest, signal);
  await assert.rejects(
    f.runtime.submit(f.manifest, f.source, signal, f.qualification),
    /CANCELLED_BEFORE_START/,
  );
  f.state.result = async () => ({
    status: "observed",
    value: { ...running(), state: "cancelled" },
  });
  await assert.rejects(f.runtime.inspect(f.manifest, signal), /TERMINATION/);
});
test("protocol/control: malformed cancellation acknowledgement is rejected", async (t) => {
  const f = await harness(t);
  for (const patch of [
    { durable: false },
    { prevents_late_submit: false },
    { terminated: true },
  ]) {
    f.state.result = async () => ({ ...tombstone(), ...patch });
    await assert.rejects(f.runtime.cancel(f.manifest, signal));
  }
});
test("protocol/control: late cancelled output survives restart and closed fresh gates; immutable bill replays", async (t) => {
  const f = await harness(t);
  let service = await createSupervisorRunnerService(f.serviceOptions);
  await service.submitRunnerJob(f.manifest, signal);
  await service.cancelRunnerJob(f.manifest, signal);
  await assert.rejects(
    service.readFinalBill(f.manifest, signal),
    /BILL_UNKNOWN/,
  );
  service.close();
  f.state.current = succeeded();
  const historical = {
    ...f.serviceOptions,
    qualification: null,
    freshEnabled: () => false,
    supervisor: { ...f.options, installedEvidence: null },
  };
  service = await createSupervisorRunnerService(historical);
  const observed = await service.reconcileRunnerJob(f.manifest, signal);
  assert.equal(observed.state, "cancelled");
  assert.equal(observed.late_result, true);
  assert.equal(observed.output_hash, supervisorByteHash(output));
  f.state.result = async (action) =>
    action === "usage"
      ? finalUsage(f)
      : { status: "observed", value: f.state.current };
  const bill = await service.readFinalBill(f.manifest, signal);
  assert.equal(bill.actual_cost_micro_usd, "6");
  service.close();
  service = await createSupervisorRunnerService(historical);
  try {
    f.state.transport = async () => {
      throw new Error("offline");
    };
    assert.deepEqual(await service.readFinalBill(f.manifest, signal), bill);
    assert(
      f.evidence.some(
        (entry) => JSON.parse(entry.response).payload.result.status === "final",
      ),
    );
  } finally {
    service.close();
  }
});
test("protocol/control: response tamper, nonce replay, request hash, scope and closed schema violations fail", async (t) => {
  const f = await harness(t);
  const mutations = [
    (e) => ({ ...e, signature: "A".repeat(86) + "==" }),
    (e) => signSupervisor({ ...e.payload, nonce: "old" }, control.privateKey),
    (e) =>
      signSupervisor({ ...e.payload, request_hash: h }, control.privateKey),
    (e) =>
      signSupervisor(
        {
          ...e.payload,
          scope: {
            ...e.payload.scope,
            account_identity_hash: "sha256:" + "b".repeat(64),
          },
        },
        control.privateKey,
      ),
    (e) =>
      signSupervisor(
        { ...e.payload, scope: { ...e.payload.scope, manifest_hash: h } },
        control.privateKey,
      ),
    (e) => signSupervisor({ ...e.payload, extra: true }, control.privateKey),
    (e) =>
      signSupervisor(
        {
          ...e.payload,
          result: { status: "observed", value: { ...running(), extra: true } },
        },
        control.privateKey,
      ),
  ];
  for (const mutate of mutations) {
    f.state.mutate = mutate;
    await assert.rejects(f.runtime.inspect(f.manifest, signal));
  }
  let saved;
  f.state.mutate = (e) => {
    saved = e;
    return e;
  };
  await f.runtime.inspect(f.manifest, signal);
  f.state.mutate = () => saved;
  await assert.rejects(f.runtime.inspect(f.manifest, signal), /BINDING/);
});
test("protocol/control: unsigned 404, redirect and noncanonical JSON never mean absence", async (t) => {
  const f = await harness(t);
  for (const response of [
    new Response("null", { status: 404 }),
    new Response("", {
      status: 302,
      headers: { location: "https://evil.invalid" },
    }),
    new Response(' {"payload":null,"signature":"bad"}'),
  ]) {
    f.state.transport = async () => response;
    await assert.rejects(f.runtime.inspect(f.manifest, signal));
  }
});
test("protocol/control: runtime switch rejected in adapter and persistent journal across restart", async (t) => {
  const f = await harness(t);
  await f.runtime.inspect(f.manifest, signal);
  f.state.current.runtime_id = "runtime-2";
  await assert.rejects(
    f.runtime.inspect(f.manifest, signal),
    /RUNTIME_CONFLICT/,
  );
  f.state.current = running();
  let service = await createSupervisorRunnerService(f.serviceOptions);
  await service.submitRunnerJob(f.manifest, signal);
  service.close();
  f.state.current.runtime_id = "runtime-2";
  service = await createSupervisorRunnerService({
    ...f.serviceOptions,
    qualification: null,
    freshEnabled: () => false,
  });
  try {
    await assert.rejects(
      service.reconcileRunnerJob(f.manifest, signal),
      /RUNTIME_ID_CONFLICT/,
    );
  } finally {
    service.close();
  }
});
test("protocol/control: final usage needs installed billing authority and complete original cost evidence", async (t) => {
  const f = await harness(t);
  const valid = await finalUsage(f);
  for (const status of ["absent", "incomplete", "unknown"]) {
    f.state.result = async () => ({ status, value: null });
    assert.equal(await f.runtime.readUsage(f.manifest, signal), null);
  }
  for (const patch of [
    { actual_cost_micro_usd: "0" },
    { complete_original_cost: false },
    { immutable_original: false },
    { termination: null },
    { billing_scheme: "cloudflare-account-total" },
  ]) {
    f.state.result = async () => ({
      ...valid,
      value: { ...valid.value, ...patch },
    });
    await assert.rejects(f.runtime.readUsage(f.manifest, signal));
  }
  f.state.result = async () => valid;
  f.state.mutate = (e) =>
    signSupervisor({ ...e.payload, key_id: "control-1" }, control.privateKey);
  await assert.rejects(f.runtime.readUsage(f.manifest, signal), /TRUST/);
  f.state.mutate = null;
  assert.deepEqual(
    await f.runtime.readUsage(f.manifest, signal),
    valid.value.meter,
  );
});
test("protocol/control: unsigned and incomplete metering preserve service unknown bill", async (t) => {
  const f = await harness(t);
  const service = await createSupervisorRunnerService(f.serviceOptions);
  try {
    await service.submitRunnerJob(f.manifest, signal);
    f.state.result = async () => ({ status: "incomplete", value: null });
    await assert.rejects(
      service.readFinalBill(f.manifest, signal),
      /BILL_UNKNOWN/,
    );
    f.state.result = async () => finalUsage(f);
    f.state.mutate = (e) => ({ payload: e.payload, signature: "unsigned" });
    await assert.rejects(
      service.readFinalBill(f.manifest, signal),
      /SIGNATURE/,
    );
    assert.equal((await service.inspectRunnerJob(f.manifest)).state, "running");
  } finally {
    service.close();
  }
});
test("protocol/control: stale or missing installed qualification refuses fresh submit but permits history", async (t) => {
  const f = await harness(t);
  for (const installedEvidence of [
    null,
    { ...f.options.installedEvidence, valid_until_ms: 1000 },
  ]) {
    const runtime = createSupervisorRuntime({
      ...f.options,
      installedEvidence,
    });
    await assert.rejects(
      runtime.submit(f.manifest, f.source, signal, f.qualification),
      /UNQUALIFIED/,
    );
    assert.equal((await runtime.inspect(f.manifest, signal)).state, "running");
  }
  const runtime = createSupervisorRuntime({
    ...f.options,
    verifyInstalledEvidence: async () => false,
  });
  await assert.rejects(
    runtime.submit(f.manifest, f.source, signal, f.qualification),
    /UNQUALIFIED/,
  );
  assert.equal(f.seen.filter((p) => p.path.endsWith("submit")).length, 0);
});
test("protocol/control: composition preserves production qualification verifier", async (t) => {
  const f = await harness(t);
  const qualification = { ...f.qualification, kind: "production" };
  const service = await createSupervisorRunnerService({
    ...f.serviceOptions,
    qualification,
    allowInjectedTest: false,
  });
  try {
    await assert.rejects(
      service.submitRunnerJob(f.manifest, signal),
      /UNQUALIFIED/,
    );
  } finally {
    service.close();
  }
  assert.equal(f.seen.length, 0);
});
test("protocol/control: artifacts are authenticated job-bound opaque references, independently bounded and hashed", async (t) => {
  const f = await harness(t);
  f.state.current = succeeded();
  const observation = await f.runtime.inspect(f.manifest, signal);
  assert.deepEqual(
    await f.runtime.readBytes(observation.output.reference, 1000, signal),
    output,
  );
  for (const reference of [
    "https://evil.invalid/secret",
    "/etc/passwd",
    "output-1",
  ])
    await assert.rejects(
      f.runtime.readBytes(reference, 1000, signal),
      /REFERENCE/,
    );
  await assert.rejects(
    f.runtime.readBytes(observation.output.reference, 1, signal),
    /REFERENCE/,
  );
  f.state.result = async () => ({
    runtime_id: "runtime-1",
    ...artifact(),
    base64: Buffer.alloc(output.length).toString("base64"),
  });
  await assert.rejects(
    f.runtime.readBytes(observation.output.reference, 1000, signal),
    /ARTIFACT/,
  );
  f.state.result = null;
  f.state.current.output.token = "https://evil.invalid/secret";
  await assert.rejects(f.runtime.inspect(f.manifest, signal), /TOKEN/);
});
test("protocol/control: retained artifacts remint after adapter restart without fresh profile", async (t) => {
  const f = await harness(t);
  f.state.current = succeeded();
  const prior = await f.runtime.inspect(f.manifest, signal);
  const restarted = createSupervisorRuntime({
    ...f.options,
    installedEvidence: null,
  });
  await assert.rejects(
    restarted.readBytes(prior.output.reference, 1000, signal),
    /REFERENCE/,
  );
  const current = await restarted.inspect(f.manifest, signal);
  assert.equal(current.output.reference, prior.output.reference);
  assert.deepEqual(
    await restarted.readBytes(current.output.reference, 1000, signal),
    output,
  );
});
test("protocol/control: transport and body ignoring abort are bounded by independent deadline", async (t) => {
  const f = await harness(t, { deadlineMs: 25 });
  f.state.transport = async () => new Promise(() => {});
  await assert.rejects(f.runtime.inspect(f.manifest, signal), /TIMEOUT/);
  f.state.transport = async () =>
    new Response(new ReadableStream({ pull: () => new Promise(() => {}) }));
  await assert.rejects(f.runtime.inspect(f.manifest, signal), /TIMEOUT/);
  const controller = new AbortController();
  f.state.transport = async () => new Promise(() => {});
  const call = f.runtime.inspect(f.manifest, controller.signal);
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(call, /ABORTED/);
});
test("protocol/control: response body bounds and source integrity prevent unbounded or substituted payloads", async (t) => {
  const f = await harness(t);
  f.state.transport = async () => new Response(" ".repeat(256 * 1024 + 1));
  await assert.rejects(f.runtime.inspect(f.manifest, signal), /LIMIT/);
  await assert.rejects(
    f.runtime.submit(
      f.manifest,
      { ...f.source, archive: new Uint8Array([3]) },
      signal,
      f.qualification,
    ),
    /SOURCE/,
  );
  const changed = structuredClone(f.manifest);
  changed.authorization.effect_id = "replacement";
  await assert.rejects(f.runtime.inspect(changed, signal), /MANIFEST/);
  changed.manifest_hash = supervisorHash(runnerManifestBody(changed));
  assert.notEqual(changed.manifest_hash, f.manifest.manifest_hash);
});

test("protocol/control: unsupported declared output bounds fail before dispatch", async (t) => {
  const f = await harness(t);
  const manifest = structuredClone(f.manifest);
  manifest.output.max_output_bytes = 16 * 1024 * 1024 + 1;
  manifest.manifest_hash = supervisorHash(runnerManifestBody(manifest));
  await assert.rejects(
    f.runtime.submit(manifest, f.source, signal, f.qualification),
  );
  assert.equal(f.seen.length, 0);
});

test("protocol/control: evidence retention failure and timeout cannot accept an observation", async (t) => {
  const f = await harness(t);
  f.state.current = succeeded();
  const rejected = createSupervisorRuntime({
    ...f.options,
    retainEvidence: async () => {
      throw new Error("evidence unavailable");
    },
  });
  await assert.rejects(
    rejected.inspect(f.manifest, signal),
    /evidence unavailable/,
  );
  let finish;
  const delayed = createSupervisorRuntime({
    ...f.options,
    deadlineMs: 15,
    retainEvidence: async () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  await assert.rejects(delayed.inspect(f.manifest, signal), /TIMEOUT/);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  const observed = await f.runtime.inspect(f.manifest, signal);
  await assert.rejects(
    delayed.readBytes(observed.output.reference, 1000, signal),
    /REFERENCE/,
  );
});

test("protocol/control: final meter rebinding, hash changes and nonfinal termination fail", async (t) => {
  const f = await harness(t);
  const valid = await finalUsage(f);
  for (const mutate of [
    (value) => {
      value.meter.job_id = "another-job";
    },
    (value) => {
      value.meter.evidence_hash = h;
    },
    (value) => {
      value.profile.price.base_micro_usd = "0";
    },
    (value) => {
      value.termination.runtime_id = "another-runtime";
    },
    (value) => {
      value.termination.process_tree_empty = false;
    },
    (value) => {
      value.termination.meter_final = false;
    },
  ]) {
    const changed = structuredClone(valid);
    mutate(changed.value);
    f.state.result = async () => changed;
    await assert.rejects(f.runtime.readUsage(f.manifest, signal));
  }
});

test("protocol/control: fresh submit needs retained control and billing trust before network dispatch", async (t) => {
  const f = await harness(t);
  for (const purpose of ["control", "original_billing"]) {
    const runtime = createSupervisorRuntime({
      ...f.options,
      retainedTrust: f.options.retainedTrust.filter(
        (key) => key.purpose === purpose,
      ),
    });
    await assert.rejects(
      runtime.submit(f.manifest, f.source, signal, f.qualification),
      /TRUST/,
    );
  }
  assert.equal(f.seen.length, 0);
});

test("protocol/control: signed over-limit meter reaches resource admission with valid hash and cost", async (t) => {
  const f = await harness(t);
  const result = await finalUsage(f);
  result.value.meter.usage.memory_mb_millis += 1;
  const { evidence_hash: _, ...body } = result.value.meter;
  result.value.meter.evidence_hash = supervisorHash(body);
  result.value.actual_cost_micro_usd = runnerUsageCost(
    result.value.profile,
    body.usage,
  );
  f.state.result = async () => result;
  await assert.rejects(
    f.runtime.readUsage(f.manifest, signal),
    /SLOP_CASH_SUPERVISOR_LIMIT/,
  );
});

test("protocol/control: noncanonical signature padding cannot produce a second encoding of signed evidence", async (t) => {
  const f = await harness(t);
  f.state.mutate = (envelope) => {
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const signature =
      envelope.signature.slice(0, 85) +
      alphabet[alphabet.indexOf(envelope.signature[85]) | 1] +
      "==";
    assert.deepEqual(
      Buffer.from(signature, "base64"),
      Buffer.from(envelope.signature, "base64"),
    );
    assert.notEqual(
      signature,
      Buffer.from(signature, "base64").toString("base64"),
    );
    return { ...envelope, signature };
  };
  await assert.rejects(
    f.runtime.inspect(f.manifest, signal),
    /SLOP_CASH_SUPERVISOR_SIGNATURE/,
  );
  assert.deepEqual(f.evidence, []);
});

test("protocol/control: request preparation cannot dispatch after lease or monotonic deadline expiry", async (t) => {
  const prepared = await fixture();
  prepared.source.archive = Buffer.alloc(16 * 1024 * 1024, 1);
  const receipt = prepared.manifest.source.receipt;
  receipt.archive.compressed_bytes = prepared.source.archive.length;
  receipt.archive.sha256 = supervisorByteHash(prepared.source.archive).slice(7);
  receipt.receipt_hash = supervisorHash(acquisitionReceiptBody(receipt));
  prepared.manifest.lease.dispatch_deadline_ms = 1100;
  prepared.manifest.manifest_hash = supervisorHash(
    runnerManifestBody(prepared.manifest),
  );
  let started;
  const f = await harness(
    t,
    {
      deadlineMs: 60000,
      now: () =>
        started === undefined
          ? 1000
          : 1000 + Math.floor(performance.now() - started),
      verifyInstalledEvidence: async () => {
        started = performance.now();
        return true;
      },
    },
    prepared,
  );
  let service = await createSupervisorRunnerService(f.serviceOptions);
  try {
    await assert.rejects(
      service.submitRunnerJob(f.manifest, signal),
      /SLOP_CASH_SUPERVISOR_UNQUALIFIED/,
    );
    assert(performance.now() - started >= 100);
    assert.deepEqual(f.seen, []);
    assert.deepEqual(f.evidence, []);
    assert.equal(
      (await service.inspectRunnerJob(f.manifest)).state,
      "submitted",
    );
    service.close();
    f.state.current = null;
    service = await createSupervisorRunnerService({
      ...f.serviceOptions,
      freshEnabled: () => false,
      qualification: null,
      supervisor: { ...f.options, installedEvidence: null },
    });
    assert.equal(
      (await service.submitRunnerJob(f.manifest, signal)).state,
      "submitted",
    );
    await assert.rejects(
      service.readFinalBill(f.manifest, signal),
      /BILL_UNKNOWN/,
    );
    assert(f.seen.every((request) => !request.path.endsWith("submit")));
  } finally {
    service.close();
  }
  f.seen.length = 0;
  const runtime = createSupervisorRuntime({
    ...f.options,
    now: () => 1000,
    deadlineMs: 25,
  });
  await assert.rejects(
    runtime.submit(f.manifest, f.source, signal, f.qualification),
    /SLOP_CASH_SUPERVISOR_TIMEOUT/,
  );
  assert.deepEqual(f.seen, []);
});

test("protocol/control: fresh evidence, qualification and profile are rechecked after source serialization", async (t) => {
  for (const expires of ["evidence", "qualification", "profile"]) {
    await t.test(expires, async (t) => {
      const prepared = await fixture();
      if (expires === "qualification")
        prepared.qualification.valid_until_ms = 1500;
      if (expires === "profile")
        prepared.qualification.resource_profile.expires_at = 1500;
      bindQualification(prepared);
      let now = 1000;
      const f = await harness(t, { now: () => now }, prepared);
      const runtime = createSupervisorRuntime({
        ...f.options,
        installedEvidence: {
          ...f.options.installedEvidence,
          valid_until_ms: expires === "evidence" ? 1500 : 10000,
        },
      });
      const from = Buffer.from;
      t.mock.method(Buffer, "from", function (value, ...args) {
        const bytes = Reflect.apply(from, Buffer, [value, ...args]);
        if (value === f.source.archive) now = 1500;
        return bytes;
      });
      await assert.rejects(
        runtime.submit(f.manifest, f.source, signal, f.qualification),
        /SLOP_CASH_SUPERVISOR_UNQUALIFIED/,
      );
      assert.deepEqual(f.seen, []);
      assert.deepEqual(f.evidence, []);
    });
  }
});

test("protocol/control: elapsed deadline rejects signed success before timers fire and leaves no runtime or artifact projection", async (t) => {
  const f = await harness(t, { deadlineMs: 25 });
  f.state.current = succeeded();
  let timerFired = false;
  const timer = setTimeout(() => {
    timerFired = true;
  }, 0);
  t.after(() => clearTimeout(timer));
  f.state.mutate = (envelope) => {
    const until = performance.now() + 60;
    while (performance.now() < until) {}
    return envelope;
  };
  await assert.rejects(
    f.runtime.inspect(f.manifest, signal),
    /SLOP_CASH_SUPERVISOR_TIMEOUT/,
  );
  assert.equal(timerFired, false);
  assert.deepEqual(f.evidence, []);
  f.state.mutate = null;
  const separate = createSupervisorRuntime({ ...f.options, deadlineMs: 200 });
  const observed = await separate.inspect(f.manifest, signal);
  await assert.rejects(
    f.runtime.readBytes(observed.output.reference, 1000, signal),
    /REFERENCE/,
  );
  f.state.current = { ...running(), runtime_id: "runtime-2" };
  assert.equal(
    (await f.runtime.inspect(f.manifest, signal)).runtime_id,
    "runtime-2",
  );
});

test("protocol/control: synchronous evidence retention cannot return a result after its elapsed deadline", async (t) => {
  const f = await harness(t);
  const runtime = createSupervisorRuntime({
    ...f.options,
    deadlineMs: 25,
    retainEvidence: async () => {
      const until = performance.now() + 60;
      while (performance.now() < until) {}
    },
  });
  await assert.rejects(
    runtime.inspect(f.manifest, signal),
    /SLOP_CASH_SUPERVISOR_TIMEOUT/,
  );
});

test("protocol/control: controlled default fetch composes both production verifiers with injected tests disabled", async (t) => {
  const prepared = await fixture();
  prepared.qualification.kind = "production";
  prepared.qualification.resource_profile.qualification = "production_e02";
  bindQualification(prepared);
  const f = await harness(t, {}, prepared);
  const { testTransport, ...supervisor } = f.options;
  t.mock.method(globalThis, "fetch", testTransport);
  let productionChecks = 0;
  let installedChecks = 0;
  const service = await createSupervisorRunnerService({
    ...f.serviceOptions,
    supervisor: {
      ...supervisor,
      verifyInstalledEvidence: async (evidence, qualification) => {
        installedChecks += 1;
        assert.equal(
          evidence.qualification_hash,
          qualification.qualification_hash,
        );
        return true;
      },
    },
    allowInjectedTest: false,
    verifyProductionQualification: async (qualification) => {
      productionChecks += 1;
      assert.deepEqual(qualification, prepared.qualification);
      return true;
    },
  });
  try {
    const observed = await service.submitRunnerJob(f.manifest, signal);
    assert.equal(observed.state, "running");
    assert.equal(observed.runtime_id, "runtime-1");
    assert.equal(productionChecks, 2);
    assert.equal(installedChecks, 1);
    assert.deepEqual(
      f.seen.map((request) => request.path),
      ["/v1/isolated-runner/submit"],
    );
    assert.equal(f.evidence.length, 1);
  } finally {
    service.close();
  }
});

test("protocol/control: continuously ready body chunks cannot starve elapsed deadline checks", async (t) => {
  const f = await harness(t, { deadlineMs: 25 });
  f.state.transport = async () => {
    const until = performance.now() + 60;
    return new Response(
      new ReadableStream({
        pull(controller) {
          if (performance.now() >= until) controller.close();
          else controller.enqueue(new Uint8Array());
        },
      }),
    );
  };
  await assert.rejects(
    f.runtime.inspect(f.manifest, signal),
    /SLOP_CASH_SUPERVISOR_TIMEOUT/,
  );
  assert.deepEqual(f.evidence, []);
});
