import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  mkdtemp,
  rm,
  readFile,
  writeFile,
  chmod,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createPrivateRunnerService } from "../src/runner-service.ts";
import {
  runnerHash,
  runnerManifestBody,
  runnerManifestIntentBody,
  parseRunnerJobManifest,
} from "../src/runner-contracts.ts";
import {
  createPrivateRunnerHandler,
  createPrivateRunnerClient,
} from "../src/runner-http.ts";
import { createPreparedSourceReader } from "../src/prepared-source.ts";
import { createRepositoryAcquisitionService } from "../src/acquisition.ts";
import {
  REPOSITORY_SOURCE_PROFILE as PROFILE,
  acquisitionReceiptBody,
  canonicalRepositoryData,
} from "../src/contracts.ts";
const h = "sha256:" + "a".repeat(64),
  raw = "a".repeat(64),
  signal = new AbortController().signal;
const identity = {
  protocol: "spawn.slop-cash.source-acquisition.v1",
  implementation_sha256: raw,
  profile_hash: h,
};
async function fixture() {
  const request = {
    schema_version: "spawn.slop-cash.repository-acquisition-request.v1",
    preparation_id: "slop_preparation_" + "a".repeat(32),
    request_hash: h,
    service_identity: identity,
    repository: PROFILE.repository,
  };
  const receipt = {
    schema_version: "spawn.slop-cash.repository-acquisition-receipt.v1",
    preparation_id: request.preparation_id,
    request_hash: h,
    service_identity: identity,
    repository: PROFILE.repository,
    archive: {
      sha256: raw,
      compressed_bytes: 1,
      expanded_bytes: 1,
      transport: "controlled_exact_archive",
    },
    source: {
      blob_count: 1,
      tree_count: 1,
      source_bytes: 1,
      files_manifest_sha256: raw,
      git_tree_verified: true,
      retained: true,
    },
    toolchain: PROFILE.toolchain,
    command_inventory: PROFILE.command_inventory.map((x) => ({
      ...x,
      execution_authorized: false,
    })),
    dependencies: {
      lock_path: PROFILE.lock.path,
      lock_sha256: PROFILE.lock.sha256,
      package_count: 20,
      acquired: false,
    },
    unmaterialized_gitlinks: PROFILE.unmaterialized_gitlinks,
    repository_commands_executed: false,
    native_compute_authorization: null,
    receipt_hash: h,
  };
  receipt.receipt_hash = await runnerHash(acquisitionReceiptBody(receipt));
  const resource_profile = {
    account_ref: "account",
    account_identity_hash: h,
    profile_id: "profile",
    qualification: "synthetic_test",
    toolchain_hash: h,
    image_digest: h,
    dependency_manifest_hash: h,
    max_cpu_millis: 1000,
    max_wall_millis: 1000,
    max_memory_mb_millis: 1024000,
    max_memory_bytes: 1048576,
    max_disk_bytes: 1048576,
    max_processes: 2,
    max_output_bytes: 1000,
    max_log_bytes: 100,
    price: {
      pricing_revision: "price-1",
      base_micro_usd: "1",
      cpu_micro_usd_per_second: "3",
      memory_micro_usd_per_gb_second: "2",
    },
    expires_at: 10000,
  };
  const execution = {
    command: ["/opt/runner/validate"],
    toolchain_hash: h,
    image_digest: h,
    dependency_manifest_hash: h,
    resource_profile_hash: await runnerHash(resource_profile),
  };
  const qualification = {
    kind: "injected_test",
    resource_profile,
    execution,
    account_identity_hash: h,
    pricing_identity_hash: await runnerHash(resource_profile.price),
    output_schema_hash: h,
    valid_until_ms: 10000,
    evidence_hash: h,
    public_internet: false,
    outbound_intercepts: false,
  };
  qualification.qualification_hash = await runnerHash(qualification);
  const manifest = {
    schema_version: "spawn.slop-cash.runner-job.v1",
    job_id: "job-1",
    source: { request, receipt },
    scope: {
      owner_id: "owner",
      project_id: "project",
      mission_id: "mission",
      work_id: "work",
      work_revision: 1,
      work_record_hash: h,
      input_manifest_hash: h,
    },
    authorization: {
      operation_hash: h,
      accepted_root_id: "root",
      accepted_leaf_id: "leaf",
      account_identity_hash: h,
      pricing_identity_hash: qualification.pricing_identity_hash,
      accepted_root_hash: h,
      accepted_leaf_hash: h,
      final_quote_hash: h,
      policy_hash: h,
      funding_policy_hash: h,
      funded_operation_id: "funded",
      effect_id: "effect",
      reservation_id: "reservation",
    },
    lease: {
      lease_id: "lease",
      generation: 1,
      dispatch_deadline_ms: 2000,
      finish_deadline_ms: 3000,
    },
    execution: {
      ...execution,
      qualification_hash: qualification.qualification_hash,
    },
    output: { schema_hash: h, max_output_bytes: 1000, max_log_bytes: 100 },
    manifest_hash: h,
  };
  manifest.manifest_hash = await runnerHash(runnerManifestBody(manifest));
  return { manifest, qualification };
}
const deferred = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { resolve, promise };
};
async function harness(t, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "runner-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { manifest, qualification } = await fixture();
  let submits = 0,
    cancels = 0,
    enabled = true,
    current = null;
  const output = new TextEncoder().encode('{"ok":true}');
  const runtime = {
    async submit(m, bytes) {
      submits++;
      assert(bytes.archive instanceof Uint8Array);
      current = {
        job_id: m.job_id,
        manifest_hash: m.manifest_hash,
        runtime_id: "runtime-1",
        state: "running",
        output: null,
        logs: null,
      };
      return current;
    },
    async inspect() {
      return current;
    },
    async cancel() {
      cancels++;
    },
    async readBytes() {
      return output;
    },
    ...overrides.runtime,
  };
  const options = {
    stateDirectory: directory,
    runtime,
    readPreparedSource: async () => ({
      archive: new Uint8Array([1]),
      files_manifest: new Uint8Array([2]),
    }),
    authorize: async () => {},
    freshEnabled: () => enabled,
    qualification,
    allowInjectedTest: true,
    now: () => 1000,
    ...overrides,
  };
  options.runtime = runtime;
  let service = await createPrivateRunnerService(options);
  t.after(() => service.close());
  return {
    manifest,
    qualification,
    runtime,
    options,
    get service() {
      return service;
    },
    async restart() {
      service.close();
      service = await createPrivateRunnerService(options);
    },
    get submits() {
      return submits;
    },
    get cancels() {
      return cancels;
    },
    off() {
      enabled = false;
    },
    setCurrent(value) {
      current = value;
    },
    success() {
      current = {
        job_id: manifest.job_id,
        manifest_hash: manifest.manifest_hash,
        runtime_id: "runtime-1",
        state: "succeeded",
        output: {
          reference: "output-1",
          hash: "sha256:" + createHash("sha256").update(output).digest("hex"),
          bytes: output.length,
        },
        logs: null,
      };
      return current;
    },
  };
}
test("closed canonical manifest, independent intent and exact hash", async () => {
  const { manifest } = await fixture();
  assert.deepEqual(parseRunnerJobManifest(manifest), manifest);
  assert.throws(() => parseRunnerJobManifest({ ...manifest, extra: 1 }));
  const intent = await runnerHash(runnerManifestIntentBody(manifest));
  manifest.authorization.operation_hash = "sha256:" + "b".repeat(64);
  assert.equal(await runnerHash(runnerManifestIntentBody(manifest)), intent);
  assert.equal(
    await runnerHash("abc"),
    "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});
test("durable exact original replay restart and gate-off observation", async (t) => {
  const x = await harness(t);
  assert.equal(
    (await x.service.submitRunnerJob(x.manifest, signal)).state,
    "running",
  );
  x.off();
  await x.restart();
  assert.equal(
    (await x.service.submitRunnerJob(x.manifest, signal)).state,
    "running",
  );
  assert.equal(x.submits, 1);
  const other = structuredClone(x.manifest);
  other.scope.owner_id = "other";
  other.manifest_hash = await runnerHash(runnerManifestBody(other));
  await assert.rejects(
    x.service.submitRunnerJob(other, signal),
    /ORIGINAL_CONFLICT/,
  );
  const alias = structuredClone(x.manifest);
  alias.job_id = "alias";
  alias.manifest_hash = await runnerHash(runnerManifestBody(alias));
  await assert.rejects(
    x.service.submitRunnerJob(alias, signal),
    /EFFECT_CONFLICT/,
  );
});
test("lost submit ACK and absent inspection never permit a replacement", async (t) => {
  let count = 0;
  const x = await harness(t, {
    runtime: {
      async submit() {
        count++;
        throw Error("lost ack");
      },
      async inspect() {
        return null;
      },
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  await x.restart();
  assert.equal(
    (await x.service.submitRunnerJob(x.manifest, signal)).state,
    "submitted",
  );
  assert.equal(count, 1);
});
test("cancellation during source transfer tombstones before runtime start", async (t) => {
  const entered = deferred(),
    release = deferred();
  const x = await harness(t, {
    readPreparedSource: async () => {
      entered.resolve();
      await release.promise;
      return { archive: new Uint8Array(), files_manifest: new Uint8Array() };
    },
  });
  const submit = x.service.submitRunnerJob(x.manifest, signal);
  await entered.promise;
  assert.equal(
    (await x.service.cancelRunnerJob(x.manifest, signal)).state,
    "cancelled",
  );
  release.resolve();
  assert.equal((await submit).state, "cancelled");
  assert.equal(x.submits, 0);
  await x.restart();
  assert.equal(
    (await x.service.submitRunnerJob(x.manifest, signal)).state,
    "cancelled",
  );
});
test("delayed submit success after cancellation is retained only as cancelled evidence", async (t) => {
  const entered = deferred(),
    release = deferred();
  const x = await harness(t, {
    runtime: {
      async submit() {
        entered.resolve();
        await release.promise;
        return x.success();
      },
    },
  });
  const submit = x.service.submitRunnerJob(x.manifest, signal);
  await entered.promise;
  await x.service.cancelRunnerJob(x.manifest, signal);
  release.resolve();
  const result = await submit;
  assert.equal(result.state, "cancelled");
  assert.equal(result.late_result, true);
  assert(result.output_hash);
});
test("independent output bytes mismatch refuses success", async (t) => {
  const x = await harness(t, {
    runtime: {
      async readBytes() {
        return new Uint8Array([0]);
      },
    },
  });
  await x.service.submitRunnerJob(x.manifest, signal);
  x.success();
  await assert.rejects(
    x.service.reconcileRunnerJob(x.manifest, signal),
    /OUTPUT_MISMATCH/,
  );
  assert.equal((await x.service.inspectRunnerJob(x.manifest)).state, "running");
});
test("no qualification and production without evidence block fresh submit", async (t) => {
  const x = await harness(t, { qualification: null });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /UNQUALIFIED/,
  );
  assert.equal(x.submits, 0);
});
test("private HTTP client preserves original identity and requires installed authentication", async (t) => {
  const x = await harness(t);
  const handler = createPrivateRunnerHandler({
    runner: x.service,
    authenticate: async () => true,
  });
  const client = createPrivateRunnerClient({ fetch: handler });
  assert.equal(
    (await client.submitRunnerJob(x.manifest, signal)).state,
    "running",
  );
  x.off();
  assert.equal(
    (await client.reconcileRunnerJob(x.manifest, signal)).state,
    "running",
  );
  const denied = createPrivateRunnerHandler({
    runner: x.service,
    authenticate: async () => false,
  });
  assert.equal(
    (
      await denied(
        new Request("https://runner/v1/runner-jobs/inspect", {
          method: "POST",
        }),
      )
    ).status,
    401,
  );
});
test(
  "exact real prepared bytes read through original acquisition owner, corrupt and symlink caches refused",
  { skip: !process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "runner-real-source-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const archive = await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH),
      tree = JSON.parse(
        await readFile(process.env.SLOP_CASH_SOURCE_TREE_PATH, "utf8"),
      );
    const owner = await createRepositoryAcquisitionService({
      stateDirectory: directory,
      loadSource: async () => ({
        archive,
        tree,
        transport: "controlled_exact_archive",
      }),
    });
    t.after(() => owner.close());
    const { manifest } = await fixture();
    manifest.source.request.service_identity = owner.identity;
    manifest.source.receipt = await owner.acquire(
      manifest.source.request,
      signal,
    );
    const reader = createPreparedSourceReader({
      stateDirectory: directory,
      acquisition: owner,
    });
    const bytes = await reader(manifest, signal);
    assert.deepEqual(bytes.archive, archive);
    assert.equal(
      createHash("sha256").update(bytes.files_manifest).digest("hex"),
      manifest.source.receipt.source.files_manifest_sha256,
    );
    const path = join(
      directory,
      manifest.source.receipt.archive.sha256 + ".tar.gz",
    );
    await chmod(path, 0o600);
    await writeFile(path, Buffer.from("corrupt"));
    await assert.rejects(reader(manifest, signal), /SOURCE_CACHE_INVALID/);
    await rm(path);
    await symlink(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH, path);
    await assert.rejects(reader(manifest, signal));
  },
);

test("final bill derives retained original resource prices from authenticated runtime usage across restart", async (t) => {
  let calls = 0;
  const x = await harness(t, {
    runtime: {
      async readUsage(m) {
        calls++;
        const body = {
          job_id: m.job_id,
          manifest_hash: m.manifest_hash,
          runtime_id: "runtime-1",
          receipt_id: "meter-1",
          usage: {
            cpu_millis: 500,
            wall_millis: 600,
            memory_mb_millis: 512000,
            output_bytes: 11,
            log_bytes: 0,
          },
          complete_original_provider_bill: true,
        };
        return { ...body, evidence_hash: await runnerHash(body) };
      },
    },
  });
  await x.service.submitRunnerJob(x.manifest, signal);
  const bill = await x.service.readFinalBill(x.manifest, signal);
  assert.equal(bill.actual_cost_micro_usd, "4");
  x.off();
  await x.restart();
  assert.deepEqual(await x.service.readFinalBill(x.manifest, signal), bill);
  assert.equal(calls, 1);
});
test("missing authenticated original usage stays unknown even after success", async (t) => {
  const x = await harness(t);
  await x.service.submitRunnerJob(x.manifest, signal);
  x.success();
  await x.service.reconcileRunnerJob(x.manifest, signal);
  await assert.rejects(
    x.service.readFinalBill(x.manifest, signal),
    /BILL_UNKNOWN/,
  );
});

test("expired lost-ACK original tombstones and cancels even when inspection is absent", async (t) => {
  let time = 1000,
    submits = 0;
  const x = await harness(t, {
    now: () => time,
    runtime: {
      async submit() {
        submits++;
        throw Error("lost ack");
      },
      async inspect() {
        return null;
      },
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  time = 4000;
  assert.equal(
    (await x.service.reconcileRunnerJob(x.manifest, signal)).state,
    "cancelled",
  );
  assert.equal(x.cancels, 1);
  await x.restart();
  assert.equal(
    (await x.service.submitRunnerJob(x.manifest, signal)).state,
    "cancelled",
  );
  assert.equal(submits, 1);
});
test("inspection crossing the finish deadline and throwing still durably cancels", async (t) => {
  let time = 1000;
  const x = await harness(t, {
    now: () => time,
    runtime: {
      async inspect() {
        time = 4000;
        throw Error("inspection unavailable");
      },
    },
  });
  await x.service.submitRunnerJob(x.manifest, signal);
  await assert.rejects(
    x.service.reconcileRunnerJob(x.manifest, signal),
    /inspection unavailable/,
  );
  assert.equal(x.cancels, 1);
  await x.restart();
  assert.equal(
    (await x.service.inspectRunnerJob(x.manifest)).state,
    "cancelled",
  );
});
test("expired original persists tombstone before cleanup failure", async (t) => {
  let time = 1000,
    cleanupAttempts = 0;
  const x = await harness(t, {
    now: () => time,
    runtime: {
      async cancel() {
        cleanupAttempts++;
        throw Error("cleanup unavailable");
      },
    },
  });
  await x.service.submitRunnerJob(x.manifest, signal);
  time = 4000;
  await assert.rejects(
    x.service.reconcileRunnerJob(x.manifest, signal),
    /cleanup unavailable/,
  );
  assert.equal(
    (await x.service.inspectRunnerJob(x.manifest)).state,
    "cancelled",
  );
  assert.equal(cleanupAttempts, 1);
});
test("timely terminal success remains byte-for-byte original on late replay", async (t) => {
  let time = 1000;
  const x = await harness(t, { now: () => time });
  await x.service.submitRunnerJob(x.manifest, signal);
  x.success();
  const completed = await x.service.reconcileRunnerJob(x.manifest, signal);
  time = 4000;
  x.runtime.inspect = async () => {
    throw Error("terminal replay must use retained history");
  };
  assert.deepEqual(
    await x.service.reconcileRunnerJob(x.manifest, signal),
    completed,
  );
  await x.restart();
  assert.deepEqual(
    await x.service.submitRunnerJob(x.manifest, signal),
    completed,
  );
  assert.equal(x.cancels, 0);
});
for (const target of ["qualification", "profile"])
  test(`${target} expiry during final authorization blocks fresh dispatch`, async (t) => {
    let time = 1000,
      checks = 0;
    const x = await harness(t, {
      now: () => time,
      authorize: async () => {
        if (++checks === 2) time = 1500;
      },
    });
    if (target === "qualification") x.qualification.valid_until_ms = 1200;
    else {
      x.qualification.resource_profile.expires_at = 1200;
      x.qualification.execution.resource_profile_hash = await runnerHash(
        x.qualification.resource_profile,
      );
      x.manifest.execution.resource_profile_hash =
        x.qualification.execution.resource_profile_hash;
    }
    const { qualification_hash: _, ...body } = x.qualification;
    x.qualification.qualification_hash = await runnerHash(body);
    x.manifest.execution.qualification_hash =
      x.qualification.qualification_hash;
    x.manifest.manifest_hash = await runnerHash(runnerManifestBody(x.manifest));
    await assert.rejects(
      x.service.submitRunnerJob(x.manifest, signal),
      /QUALIFICATION_EXPIRED/,
    );
    assert.equal(x.submits, 0);
    assert.equal(
      (await x.service.inspectRunnerJob(x.manifest)).state,
      "pending",
    );
  });
async function metered(manifest, runtimeId) {
  const body = {
    job_id: manifest.job_id,
    manifest_hash: manifest.manifest_hash,
    runtime_id: runtimeId,
    receipt_id: "meter-identity",
    usage: {
      cpu_millis: 1,
      wall_millis: 1,
      memory_mb_millis: 1,
      output_bytes: 0,
      log_bytes: 0,
    },
    complete_original_provider_bill: true,
  };
  return { ...body, evidence_hash: await runnerHash(body) };
}
for (const state of ["submitted", "running", "cancelled"])
  test(`first runtime identity cannot change from ${state}, including final billing`, async (t) => {
    const x = await harness(t);
    await x.service.submitRunnerJob(x.manifest, signal);
    if (state === "cancelled")
      await x.service.cancelRunnerJob(x.manifest, signal);
    x.setCurrent({
      job_id: x.manifest.job_id,
      manifest_hash: x.manifest.manifest_hash,
      runtime_id: "runtime-2",
      state,
      output: null,
      logs: null,
    });
    await assert.rejects(
      x.service.reconcileRunnerJob(x.manifest, signal),
      /RUNTIME_ID_CONFLICT/,
    );
    x.runtime.readUsage = (m) => metered(m, "runtime-2");
    await assert.rejects(
      x.service.readFinalBill(x.manifest, signal),
      /RUNTIME_ID_CONFLICT/,
    );
    x.runtime.readUsage = (m) => metered(m, null);
    await assert.rejects(
      x.service.readFinalBill(x.manifest, signal),
      /RUNTIME_ID_CONFLICT/,
    );
    await x.restart();
    assert.equal(
      (await x.service.inspectRunnerJob(x.manifest)).runtime_id,
      "runtime-1",
    );
    x.runtime.readUsage = (m) => metered(m, "runtime-1");
    assert.equal(
      (await x.service.readFinalBill(x.manifest, signal)).provider_request_id,
      "runtime-1",
    );
  });
test("lost ACK permits learning first runtime identity and preserves it across restart", async (t) => {
  const x = await harness(t, {
    runtime: {
      async submit() {
        throw Error("lost ack");
      },
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  assert.equal((await x.service.inspectRunnerJob(x.manifest)).runtime_id, null);
  x.setCurrent({
    job_id: x.manifest.job_id,
    manifest_hash: x.manifest.manifest_hash,
    runtime_id: "runtime-learned",
    state: "running",
    output: null,
    logs: null,
  });
  assert.equal(
    (await x.service.reconcileRunnerJob(x.manifest, signal)).runtime_id,
    "runtime-learned",
  );
  await x.restart();
  x.runtime.readUsage = (m) => metered(m, "runtime-learned");
  assert.equal(
    (await x.service.readFinalBill(x.manifest, signal)).provider_request_id,
    "runtime-learned",
  );
});
test("observation identity learned while billing awaits cannot be replaced at bill persistence", async (t) => {
  const entered = deferred(),
    release = deferred();
  const x = await harness(t, {
    runtime: {
      async submit() {
        throw Error("lost ack");
      },
      async readUsage(m) {
        entered.resolve();
        await release.promise;
        return metered(m, "runtime-2");
      },
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  const bill = x.service.readFinalBill(x.manifest, signal);
  await entered.promise;
  x.setCurrent({
    job_id: x.manifest.job_id,
    manifest_hash: x.manifest.manifest_hash,
    runtime_id: "runtime-1",
    state: "running",
    output: null,
    logs: null,
  });
  await x.service.reconcileRunnerJob(x.manifest, signal);
  release.resolve();
  await assert.rejects(bill, /RUNTIME_ID_CONFLICT/);
});
test("authenticated bill can pin first nonnull identity before observation and reject a replacement", async (t) => {
  const x = await harness(t, {
    runtime: {
      async submit() {
        throw Error("lost ack");
      },
      readUsage: (m) => metered(m, "meter-runtime"),
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  const bill = await x.service.readFinalBill(x.manifest, signal);
  assert.equal(bill.provider_request_id, "meter-runtime");
  await x.service.cancelRunnerJob(x.manifest, signal);
  assert.equal(
    (await x.service.inspectRunnerJob(x.manifest)).runtime_id,
    "meter-runtime",
  );
  x.setCurrent({
    job_id: x.manifest.job_id,
    manifest_hash: x.manifest.manifest_hash,
    runtime_id: "runtime-2",
    state: "running",
    output: null,
    logs: null,
  });
  await assert.rejects(
    x.service.reconcileRunnerJob(x.manifest, signal),
    /RUNTIME_ID_CONFLICT/,
  );
  assert.deepEqual(await x.service.readFinalBill(x.manifest, signal), bill);
});
test("unknown runtime identity still permits authenticated factual null-ID billing", async (t) => {
  const x = await harness(t, {
    runtime: {
      async submit() {
        throw Error("lost ack");
      },
      readUsage: (m) => metered(m, null),
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  assert.equal(
    (await x.service.readFinalBill(x.manifest, signal)).provider_request_id,
    null,
  );
});

test("retained null-ID bill replays exactly after learning runtime identity and restart", async (t) => {
  const x = await harness(t, {
    runtime: {
      async submit() {
        throw Error("lost ack");
      },
      readUsage: (m) => metered(m, null),
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  const originalBill = await x.service.readFinalBill(x.manifest, signal);
  const originalBytes = JSON.stringify(originalBill);
  assert.equal(originalBill.provider_request_id, null);
  x.setCurrent({
    job_id: x.manifest.job_id,
    manifest_hash: x.manifest.manifest_hash,
    runtime_id: "runtime-learned",
    state: "running",
    output: null,
    logs: null,
  });
  await x.service.reconcileRunnerJob(x.manifest, signal);
  await x.restart();
  x.runtime.readUsage = async () => {
    throw Error("retained bill must not request new usage");
  };
  assert.equal(
    JSON.stringify(await x.service.readFinalBill(x.manifest, signal)),
    originalBytes,
  );
  assert.equal(
    (await x.service.inspectRunnerJob(x.manifest)).runtime_id,
    "runtime-learned",
  );
  x.setCurrent({
    job_id: x.manifest.job_id,
    manifest_hash: x.manifest.manifest_hash,
    runtime_id: "runtime-replacement",
    state: "running",
    output: null,
    logs: null,
  });
  await assert.rejects(
    x.service.reconcileRunnerJob(x.manifest, signal),
    /RUNTIME_ID_CONFLICT/,
  );
  assert.equal(
    JSON.stringify(await x.service.readFinalBill(x.manifest, signal)),
    originalBytes,
  );
  assert.equal(
    (await x.service.inspectRunnerJob(x.manifest)).runtime_id,
    "runtime-learned",
  );
});

test("never-dispatched cancellation provides distinct durable proof with gates and qualification absent", async (t) => {
  const x = await harness(t, {
    qualification: null,
    freshEnabled: () => false,
  });
  await x.service.cancelRunnerJob(x.manifest, signal);
  const proof = await x.service.readFinalBill(x.manifest, signal);
  assert.equal(proof.version, "spawn.repository-compute.no-dispatch-proof.v1");
  assert.equal(proof.dispatch_intent, false);
  assert.equal(proof.cancelled, true);
  assert.equal("usage" in proof, false);
  assert.equal("actual_cost_micro_usd" in proof, false);
  const { evidence_hash, ...body } = proof;
  assert.equal(evidence_hash, await runnerHash(body));
  await x.restart();
  assert.equal(
    JSON.stringify(await x.service.readFinalBill(x.manifest, signal)),
    JSON.stringify(proof),
  );
  assert.equal(
    (await x.service.submitRunnerJob(x.manifest, signal)).state,
    "cancelled",
  );
  assert.equal(x.submits, 0);
});
test("never-dispatched proof fences a source-transfer race without inventing runtime usage", async (t) => {
  const entered = deferred(),
    release = deferred();
  const x = await harness(t, {
    readPreparedSource: async () => {
      entered.resolve();
      await release.promise;
      return { archive: new Uint8Array(), files_manifest: new Uint8Array() };
    },
    runtime: {
      async readUsage() {
        throw Error("must not meter never-dispatched original");
      },
    },
  });
  const submit = x.service.submitRunnerJob(x.manifest, signal);
  await entered.promise;
  await x.service.cancelRunnerJob(x.manifest, signal);
  const proof = await x.service.readFinalBill(x.manifest, signal);
  assert.equal(proof.version, "spawn.repository-compute.no-dispatch-proof.v1");
  release.resolve();
  assert.equal((await submit).state, "cancelled");
  assert.equal(x.submits, 0);
  assert.deepEqual(await x.service.readFinalBill(x.manifest, signal), proof);
});
test("cancellation after persisted intent and lost ACK never supplies a no-dispatch proof", async (t) => {
  const x = await harness(t, {
    runtime: {
      async submit() {
        throw Error("lost ack");
      },
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  await x.service.cancelRunnerJob(x.manifest, signal);
  await assert.rejects(
    x.service.readFinalBill(x.manifest, signal),
    /BILL_UNKNOWN/,
  );
  await x.restart();
  await assert.rejects(
    x.service.readFinalBill(x.manifest, signal),
    /BILL_UNKNOWN/,
  );
});
test("pending but uncancelled original cannot mint a no-dispatch proof", async (t) => {
  const x = await harness(t, {
    readPreparedSource: async () => {
      throw Error("source unavailable");
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /source unavailable/,
  );
  await assert.rejects(
    x.service.readFinalBill(x.manifest, signal),
    /BILL_UNKNOWN/,
  );
});

test("runtime-down zero-intent cancellation and historical replay need no runtime I/O", async (t) => {
  let runtimeCalls = 0;
  const unavailable = async () => {
    runtimeCalls++;
    throw Error("runtime unavailable");
  };
  const x = await harness(t, {
    qualification: null,
    freshEnabled: () => false,
    runtime: {
      submit: unavailable,
      inspect: unavailable,
      cancel: unavailable,
      readUsage: unavailable,
      readBytes: unavailable,
    },
  });
  const client = () =>
    createPrivateRunnerClient({
      fetch: createPrivateRunnerHandler({
        runner: x.service,
        authenticate: async () => true,
      }),
    });
  const cancelled = await client().cancelRunnerJob(x.manifest, signal);
  assert.equal(cancelled.state, "cancelled");
  const proof = await x.service.readFinalBill(x.manifest, signal);
  assert.equal(proof.version, "spawn.repository-compute.no-dispatch-proof.v1");
  await x.restart();
  assert.deepEqual(
    await client().cancelRunnerJob(x.manifest, signal),
    cancelled,
  );
  assert.deepEqual(
    await client().reconcileRunnerJob(x.manifest, signal),
    cancelled,
  );
  assert.deepEqual(
    await client().submitRunnerJob(x.manifest, signal),
    cancelled,
  );
  assert.deepEqual(await x.service.readFinalBill(x.manifest, signal), proof);
  assert.equal(runtimeCalls, 0);
});
test("runtime-down zero-intent cancellation fences source preparation without cleanup I/O", async (t) => {
  const entered = deferred(),
    release = deferred();
  let runtimeCalls = 0;
  const unavailable = async () => {
    runtimeCalls++;
    throw Error("runtime unavailable");
  };
  const x = await harness(t, {
    readPreparedSource: async () => {
      entered.resolve();
      await release.promise;
      return { archive: new Uint8Array(), files_manifest: new Uint8Array() };
    },
    runtime: {
      submit: unavailable,
      cancel: unavailable,
      inspect: unavailable,
      readUsage: unavailable,
    },
  });
  const pending = x.service.submitRunnerJob(x.manifest, signal);
  await entered.promise;
  assert.equal(
    (await x.service.cancelRunnerJob(x.manifest, signal)).state,
    "cancelled",
  );
  assert.equal(
    (await x.service.readFinalBill(x.manifest, signal)).version,
    "spawn.repository-compute.no-dispatch-proof.v1",
  );
  release.resolve();
  assert.equal((await pending).state, "cancelled");
  assert.equal(runtimeCalls, 0);
});
test("runtime-down cancellation after dispatch intent still attempts cleanup and keeps billing unknown", async (t) => {
  let cleanupCalls = 0;
  const x = await harness(t, {
    runtime: {
      async submit() {
        throw Error("lost ack");
      },
      async cancel() {
        cleanupCalls++;
        throw Error("runtime unavailable");
      },
    },
  });
  await assert.rejects(
    x.service.submitRunnerJob(x.manifest, signal),
    /lost ack/,
  );
  await assert.rejects(
    x.service.cancelRunnerJob(x.manifest, signal),
    /runtime unavailable/,
  );
  assert.equal(
    (await x.service.inspectRunnerJob(x.manifest)).state,
    "cancelled",
  );
  await assert.rejects(
    x.service.readFinalBill(x.manifest, signal),
    /BILL_UNKNOWN/,
  );
  await x.restart();
  await assert.rejects(
    x.service.cancelRunnerJob(x.manifest, signal),
    /runtime unavailable/,
  );
  await assert.rejects(
    x.service.reconcileRunnerJob(x.manifest, signal),
    /runtime unavailable/,
  );
  await assert.rejects(
    x.service.readFinalBill(x.manifest, signal),
    /BILL_UNKNOWN/,
  );
  assert.equal(cleanupCalls, 3);
});

for (const action of [
  "cancelRunnerJob",
  "reconcileRunnerJob",
  "inspectRunnerJob",
  "submitRunnerJob",
]) {
  test(`zero-intent crash cutpoint repairs stale pending receipt through ${action}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "runner-tombstone-crash-"));
    const { manifest, qualification } = await fixture();
    let runtimeCalls = 0;
    const unavailable = async () => {
      runtimeCalls++;
      throw Error("runtime unavailable");
    };
    const options = {
      stateDirectory: directory,
      runtime: {
        submit: unavailable,
        cancel: unavailable,
        inspect: unavailable,
        readUsage: unavailable,
        readBytes: unavailable,
      },
      readPreparedSource: async () => {
        throw Error("source unavailable");
      },
      authorize: async () => {},
      freshEnabled: () => true,
      qualification,
      allowInjectedTest: true,
      now: () => 1000,
    };
    let service = await createPrivateRunnerService(options);
    t.after(async () => {
      service.close();
      await rm(directory, { recursive: true, force: true });
    });
    await assert.rejects(
      service.submitRunnerJob(manifest, signal),
      /source unavailable/,
    );
    const pending = await service.inspectRunnerJob(manifest);
    assert.equal(pending.state, "pending");
    assert.equal(pending.cancellation_requested, false);
    service.close();
    // Exact reachable durable state: cancellation's flag UPDATE committed, but
    // the process stopped before writing its new receipt. No live owner is open.
    const db = new DatabaseSync(join(directory, "runner.sqlite"));
    db.prepare("UPDATE runner_originals SET cancelled=1 WHERE job_id=?").run(
      manifest.job_id,
    );
    const cut = db
      .prepare(
        "SELECT cancelled,dispatch_intent,receipt FROM runner_originals WHERE job_id=?",
      )
      .get(manifest.job_id);
    assert.equal(cut.cancelled, 1);
    assert.equal(cut.dispatch_intent, 0);
    assert.equal(JSON.parse(cut.receipt).state, "pending");
    db.close();
    service = await createPrivateRunnerService({
      ...options,
      qualification: null,
      freshEnabled: () => false,
    });
    const client = () =>
      createPrivateRunnerClient({
        fetch: createPrivateRunnerHandler({
          runner: service,
          authenticate: async () => true,
        }),
      });
    const repaired = await client()[action](manifest, signal);
    assert.equal(repaired.state, "cancelled");
    assert.equal(repaired.cancellation_requested, true);
    const proof = await service.readFinalBill(manifest, signal);
    assert.equal(
      proof.version,
      "spawn.repository-compute.no-dispatch-proof.v1",
    );
    service.close();
    service = await createPrivateRunnerService({
      ...options,
      qualification: null,
      freshEnabled: () => false,
    });
    assert.deepEqual(
      await client().cancelRunnerJob(manifest, signal),
      repaired,
    );
    assert.deepEqual(
      await client().reconcileRunnerJob(manifest, signal),
      repaired,
    );
    assert.deepEqual(await client().inspectRunnerJob(manifest), repaired);
    assert.deepEqual(
      await client().submitRunnerJob(manifest, signal),
      repaired,
    );
    assert.deepEqual(await service.readFinalBill(manifest, signal), proof);
    assert.equal(runtimeCalls, 0);
  });
}
