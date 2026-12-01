import { randomBytes, type KeyObject } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  canonicalRepositoryData as canonical,
  REPOSITORY_SOURCE_PROFILE,
} from "./contracts.ts";
import {
  closed,
  parseRunnerJobManifest,
  runnerAssert,
  runnerManifestBody,
  runnerHashString,
  type RunnerJobManifest,
} from "./runner-contracts.ts";
import {
  parseRunnerFinalUsage,
  parseRunnerResourceProfile,
  runnerUsageCost,
} from "./runner-resources.ts";
import {
  createPrivateRunnerService,
  type PrivateRunnerRuntime,
  type RunnerQualification,
  type RuntimeObservation,
} from "./runner-service.ts";
import {
  SUPERVISOR_PROTOCOL,
  SUPERVISOR_EXECUTION_PROTOCOL,
  SUPERVISOR_BILLING,
  supervisorHash,
  supervisorByteHash,
  supervisorScope,
  supervisorToken,
  supervisorInteger,
  supervisorProtocolPath,
  signSupervisor,
  verifySupervisor,
  parseSupervisorObservation,
  parseSupervisorTermination,
  parseSupervisorTombstone,
  type SupervisorIdentity,
  type SupervisorRequest,
  type SupervisorAction,
  type SupervisorArtifact,
  type SupervisorProtocol,
} from "./supervisor-protocol.ts";

import type { SupervisorEvidenceRecord } from "./supervisor-evidence.ts";

export interface SupervisorTrust extends SupervisorIdentity {
  key_id: string;
  purpose: "control" | "original_billing";
  public_key: KeyObject;
}
export interface InstalledSupervisorEvidence extends SupervisorIdentity {
  evidence_hash: string;
  valid_until_ms: number;
  billing_scheme: typeof SUPERVISOR_BILLING;
}
export interface SupervisorRuntimeOptions {
  protocol?: SupervisorProtocol;
  origin: string;
  hostIdentityHash: string;
  clientKeyId: string;
  clientPrivateKey: KeyObject;
  retainedTrust: readonly SupervisorTrust[];
  installedEvidence: InstalledSupervisorEvidence | null;
  verifyInstalledEvidence(
    evidence: InstalledSupervisorEvidence,
    qualification: RunnerQualification,
  ): Promise<boolean>;
  retainEvidence(record: SupervisorEvidenceRecord): Promise<void>;
  deadlineMs: number;
  now?: () => number;
  testTransport?: typeof fetch;
}
const MAX_CONTROL_BYTES = 256 * 1024;
const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
async function boundedBody(
  response: Response,
  maximum: number,
  signal: AbortSignal,
  checkActive: () => void,
): Promise<string> {
  const reader = response.body?.getReader();
  runnerAssert(reader, "SLOP_CASH_SUPERVISOR_BODY");
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      checkActive();
      const { done, value } = await reader.read();
      checkActive();
      if (done) break;
      length += value.byteLength;
      runnerAssert(length <= maximum, "SLOP_CASH_SUPERVISOR_LIMIT");
      chunks.push(value);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, length),
    );
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}
export function createSupervisorRuntime(
  options: SupervisorRuntimeOptions,
): PrivateRunnerRuntime {
  const url = new URL(options.origin);
  runnerAssert(
    url.protocol === "https:" &&
      url.origin === options.origin &&
      !url.username &&
      !url.password,
    "SLOP_CASH_SUPERVISOR_ORIGIN",
  );
  runnerAssert(
    Number.isSafeInteger(options.deadlineMs) &&
      options.deadlineMs > 0 &&
      options.deadlineMs <= 60_000,
    "SLOP_CASH_SUPERVISOR_DEADLINE",
  );
  supervisorToken(options.clientKeyId);
  const host = runnerHashString(options.hostIdentityHash);
  const protocol = options.protocol ?? SUPERVISOR_PROTOCOL;
  runnerAssert(
    protocol === SUPERVISOR_PROTOCOL || protocol === SUPERVISOR_EXECUTION_PROTOCOL,
    "SLOP_CASH_SUPERVISOR_VERSION",
  );
  runnerAssert(
    options.clientPrivateKey.type === "private" &&
      options.clientPrivateKey.asymmetricKeyType === "ed25519",
    "SLOP_CASH_SUPERVISOR_KEY",
  );
  const trust = options.retainedTrust.map((item) => {
    supervisorToken(item.key_id);
    for (const value of [
      item.host_identity_hash,
      item.account_identity_hash,
      item.pricing_identity_hash,
      item.qualification_hash,
    ])
      runnerHashString(value);
    runnerAssert(
      ["control", "original_billing"].includes(item.purpose) &&
        item.public_key.type === "public" &&
        item.public_key.asymmetricKeyType === "ed25519",
      "SLOP_CASH_SUPERVISOR_KEY",
    );
    return { ...item };
  });
  const evidence = options.installedEvidence
    ? structuredClone(options.installedEvidence)
    : null;
  const now = options.now ?? Date.now;
  const transport = options.testTransport ?? globalThis.fetch;
  const artifacts = new Map<
    string,
    {
      manifest: RunnerJobManifest;
      runtime: string;
      artifact: SupervisorArtifact;
    }
  >();
  const runtimes = new Map<string, string>();
  function pin(
    manifest: RunnerJobManifest,
    runtime: string | null,
    checkActive: () => void,
  ) {
    const key = supervisorScope(manifest, host).job_key;
    const previous = runtimes.get(key);
    runnerAssert(
      !previous || previous === runtime,
      "SLOP_CASH_SUPERVISOR_RUNTIME_CONFLICT",
    );
    checkActive();
    if (runtime !== null) runtimes.set(key, runtime);
  }
  async function original(raw: RunnerJobManifest) {
    const manifest = parseRunnerJobManifest(raw);
    runnerAssert(
      manifest.manifest_hash === supervisorHash(runnerManifestBody(manifest)),
      "SLOP_CASH_SUPERVISOR_MANIFEST",
    );
    return manifest;
  }
  async function call(
    action: SupervisorAction,
    manifest: RunnerJobManifest,
    input: unknown,
    signal: AbortSignal,
    maximum = MAX_CONTROL_BYTES,
    admitDispatch?: () => void,
  ) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const deadline = performance.now() + options.deadlineMs;
    function checkActive() {
      signal.throwIfAborted();
      if (performance.now() >= deadline) {
        controller.abort();
        throw new Error("SLOP_CASH_SUPERVISOR_TIMEOUT");
      }
      controller.signal.throwIfAborted();
    }
    let timer: ReturnType<typeof setTimeout>;
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => {
        controller.abort();
        reject(new Error("SLOP_CASH_SUPERVISOR_ABORTED"));
      };
      signal.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("SLOP_CASH_SUPERVISOR_TIMEOUT"));
      }, options.deadlineMs);
    });
    const work = async () => {
      const body = { manifest, input };
      const payload: SupervisorRequest = {
        version: protocol,
        key_id: options.clientKeyId,
        nonce: randomBytes(32).toString("hex"),
        origin: url.origin,
        method: "POST",
        path: supervisorProtocolPath(protocol, action),
        scope: supervisorScope(manifest, host),
        body_hash: supervisorHash(body),
        body,
      };
      const request = canonical(
        signSupervisor(payload, options.clientPrivateKey),
      );
      checkActive();
      admitDispatch?.();
      checkActive();
      const response = await transport(url.origin + payload.path, {
        method: "POST",
        body: request,
        headers: { "content-type": "application/json" },
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
      checkActive();
      runnerAssert(
        response.status === 200 &&
          !response.redirected &&
          (!response.url || response.url === url.origin + payload.path),
        "SLOP_CASH_SUPERVISOR_TRANSPORT_UNCERTAIN",
      );
      const text = await boundedBody(
        response,
        maximum,
        controller.signal,
        checkActive,
      );
      checkActive();
      const raw = JSON.parse(text);
      runnerAssert(
        canonical(raw) === text,
        "SLOP_CASH_SUPERVISOR_NONCANONICAL",
      );
      checkActive();
      const envelope = closed(raw, ["payload", "signature"]);
      const reply = closed(envelope.payload, [
        "version",
        "key_id",
        "nonce",
        "request_hash",
        "scope",
        "result",
      ]);
      const key = trust.find(
        (item) =>
          item.key_id === reply.key_id &&
          item.purpose ===
            (action === "usage" ? "original_billing" : "control") &&
          item.host_identity_hash === host &&
          item.account_identity_hash === payload.scope.account_identity_hash &&
          item.pricing_identity_hash === payload.scope.pricing_identity_hash &&
          item.qualification_hash === payload.scope.qualification_hash,
      );
      runnerAssert(key, "SLOP_CASH_SUPERVISOR_TRUST");
      verifySupervisor(raw, key.public_key);
      runnerAssert(
        reply.version === protocol &&
          reply.nonce === payload.nonce &&
          reply.request_hash === supervisorHash(payload) &&
          canonical(reply.scope) === canonical(payload.scope),
        "SLOP_CASH_SUPERVISOR_BINDING",
      );
      const { body: _, ...requestIdentity } = payload;
      const record = {
        request_hash: supervisorHash(payload),
        request: requestIdentity,
        response: text,
        evidence_hash: supervisorHash(raw),
      };
      checkActive();
      await options.retainEvidence(record);
      checkActive();
      return { result: reply.result, checkActive };
    };
    try {
      return await Promise.race([work(), stopped]);
    } finally {
      clearTimeout(timer!);
      signal.removeEventListener("abort", abort);
    }
  }
  function observation(
    raw: unknown,
    manifest: RunnerJobManifest,
    checkActive: () => void,
  ): RuntimeObservation {
    const value = parseSupervisorObservation(raw, manifest, protocol);
    const retained: [string, SupervisorArtifact][] = [];
    function reference(artifact: SupervisorArtifact | null) {
      if (!artifact) return null;
      const reference =
        "supervisor_" +
        supervisorHash({
          scope: supervisorScope(manifest, host),
          runtime: value.runtime_id,
          artifact,
        }).slice(7);
      retained.push([reference, artifact]);
      return { reference, hash: artifact.hash, bytes: artifact.bytes };
    }
    const result = {
      job_id: manifest.job_id,
      manifest_hash: manifest.manifest_hash,
      runtime_id: value.runtime_id,
      state: value.state,
      output: reference(value.output),
      logs: reference(value.logs),
    };
    checkActive();
    pin(manifest, value.runtime_id, checkActive);
    for (const [reference, artifact] of retained)
      artifacts.set(reference, {
        manifest,
        runtime: value.runtime_id,
        artifact,
      });
    return result;
  }
  return {
    async submit(raw, source, signal, qualification) {
      const manifest = await original(raw);
      const scope = supervisorScope(manifest, host);
      runnerAssert(
        ["control", "original_billing"].every((purpose) =>
          trust.some(
            (item) =>
              item.purpose === purpose &&
              item.host_identity_hash === host &&
              item.account_identity_hash === scope.account_identity_hash &&
              item.pricing_identity_hash === scope.pricing_identity_hash &&
              item.qualification_hash === scope.qualification_hash,
          ),
        ),
        "SLOP_CASH_SUPERVISOR_TRUST",
      );
      runnerAssert(
        evidence &&
          evidence.valid_until_ms > now() &&
          qualification.valid_until_ms > now() &&
          qualification.resource_profile.expires_at > now() &&
          evidence.billing_scheme === SUPERVISOR_BILLING &&
          evidence.host_identity_hash === host &&
          evidence.account_identity_hash === scope.account_identity_hash &&
          evidence.pricing_identity_hash === scope.pricing_identity_hash &&
          evidence.qualification_hash === scope.qualification_hash &&
          evidence.evidence_hash === qualification.evidence_hash &&
          (await options.verifyInstalledEvidence(
            evidence,
            structuredClone(qualification),
          )),
        "SLOP_CASH_SUPERVISOR_UNQUALIFIED",
      );
      runnerAssert(
        !options.testTransport || qualification.kind === "injected_test",
        "SLOP_CASH_SUPERVISOR_TEST_TRANSPORT",
      );
      signal.throwIfAborted();
      function admitDispatch() {
        const current = now();
        runnerAssert(
          evidence &&
            evidence.valid_until_ms > current &&
            qualification.valid_until_ms > current &&
            qualification.resource_profile.expires_at > current &&
            current < manifest.lease.dispatch_deadline_ms,
          "SLOP_CASH_SUPERVISOR_UNQUALIFIED",
        );
      }
      admitDispatch();
      const limits = REPOSITORY_SOURCE_PROFILE.acquisition_limits;
      runnerAssert(
        source.archive instanceof Uint8Array &&
          source.files_manifest instanceof Uint8Array &&
          source.archive.length ===
            manifest.source.receipt.archive.compressed_bytes &&
          source.archive.length <= limits.compressed_bytes &&
          source.files_manifest.length <= limits.metadata_bytes &&
          supervisorByteHash(source.archive) ===
            "sha256:" + manifest.source.receipt.archive.sha256 &&
          supervisorByteHash(source.files_manifest) ===
            "sha256:" + manifest.source.receipt.source.files_manifest_sha256,
        "SLOP_CASH_SUPERVISOR_SOURCE",
      );
      const reply = await call(
        "submit",
        manifest,
        {
          archive_base64: Buffer.from(source.archive).toString("base64"),
          files_manifest_base64: Buffer.from(source.files_manifest).toString(
            "base64",
          ),
          qualification,
        },
        signal,
        MAX_CONTROL_BYTES,
        admitDispatch,
      );
      const result = closed(reply.result, ["status", "value"]);
      if (result.status === "cancelled_before_start") {
        const runtime = parseSupervisorTombstone(result.value);
        reply.checkActive();
        pin(manifest, runtime, reply.checkActive);
        throw new Error("SLOP_CASH_SUPERVISOR_CANCELLED_BEFORE_START");
      }
      runnerAssert(result.status === "observed", "SLOP_CASH_SUPERVISOR_STATE");
      return observation(result.value, manifest, reply.checkActive);
    },
    async inspect(raw, signal) {
      const manifest = await original(raw);
      const reply = await call("inspect", manifest, null, signal);
      const result = closed(reply.result, ["status", "value"]);
      if (result.status === "absent") {
        runnerAssert(result.value === null, "SLOP_CASH_SUPERVISOR_STATE");
        reply.checkActive();
        return null;
      }
      if (protocol === SUPERVISOR_EXECUTION_PROTOCOL &&
        result.status === "cancelled_before_start") {
        const runtime = parseSupervisorTombstone(result.value);
        reply.checkActive();
        pin(manifest, runtime, reply.checkActive);
        return null;
      }
      runnerAssert(result.status === "observed", "SLOP_CASH_SUPERVISOR_STATE");
      return observation(result.value, manifest, reply.checkActive);
    },
    async cancel(raw, signal) {
      const manifest = await original(raw);
      const reply = await call("cancel", manifest, null, signal);
      const runtime = parseSupervisorTombstone(reply.result);
      reply.checkActive();
      pin(manifest, runtime, reply.checkActive);
    },
    async readUsage(raw, signal) {
      const manifest = await original(raw);
      const reply = await call("usage", manifest, null, signal);
      const result = closed(reply.result, ["status", "value"]);
      if (["absent", "incomplete", "unknown"].includes(String(result.status))) {
        runnerAssert(result.value === null, "SLOP_CASH_SUPERVISOR_USAGE");
        reply.checkActive();
        return null;
      }
      runnerAssert(result.status === "final", "SLOP_CASH_SUPERVISOR_USAGE");
      const value = closed(result.value, [
        "billing_scheme",
        "profile",
        "meter",
        "termination",
        "actual_cost_micro_usd",
        "complete_original_cost",
        "immutable_original",
      ]);
      runnerAssert(
        value.billing_scheme === SUPERVISOR_BILLING &&
          value.complete_original_cost === true &&
          value.immutable_original === true,
        "SLOP_CASH_SUPERVISOR_USAGE",
      );
      const profile = parseRunnerResourceProfile(value.profile);
      runnerAssert(
        supervisorHash(profile) === manifest.execution.resource_profile_hash &&
          supervisorHash(profile.price) ===
            manifest.authorization.pricing_identity_hash &&
          profile.account_identity_hash ===
            manifest.authorization.account_identity_hash,
        "SLOP_CASH_SUPERVISOR_PRICING",
      );
      const meter = parseRunnerFinalUsage(value.meter);
      const { evidence_hash, ...body } = meter;
      runnerAssert(
        meter.job_id === manifest.job_id &&
          meter.manifest_hash === manifest.manifest_hash &&
          meter.runtime_id !== null &&
          evidence_hash === supervisorHash(body),
        "SLOP_CASH_SUPERVISOR_USAGE",
      );
      supervisorToken(meter.runtime_id);
      parseSupervisorTermination(value.termination, meter.runtime_id);
      runnerAssert(
        value.actual_cost_micro_usd === runnerUsageCost(profile, meter.usage),
        "SLOP_CASH_SUPERVISOR_COST",
      );
      for (const key of [
        "cpu_millis",
        "wall_millis",
        "memory_mb_millis",
        "output_bytes",
        "log_bytes",
      ] as const)
        supervisorInteger(
          meter.usage[key],
          Number(profile[("max_" + key) as keyof typeof profile]),
        );
      reply.checkActive();
      pin(manifest, meter.runtime_id, reply.checkActive);
      return meter;
    },
    async readBytes(reference, maximum, signal) {
      supervisorInteger(maximum, MAX_ARTIFACT_BYTES);
      const retained = artifacts.get(reference);
      runnerAssert(
        retained && retained.artifact.bytes <= maximum,
        "SLOP_CASH_SUPERVISOR_REFERENCE",
      );
      const { manifest, runtime, artifact } = retained;
      const reply = await call(
        "artifact",
        manifest,
        { runtime_id: runtime, token: artifact.token },
        signal,
        Math.ceil(artifact.bytes / 3) * 4 + MAX_CONTROL_BYTES,
      );
      const value = closed(reply.result, [
        "runtime_id",
        "token",
        "hash",
        "bytes",
        "base64",
      ]);
      runnerAssert(
        value.runtime_id === runtime &&
          value.token === artifact.token &&
          value.hash === artifact.hash &&
          value.bytes === artifact.bytes &&
          typeof value.base64 === "string" &&
          value.base64.length <= Math.ceil(artifact.bytes / 3) * 4,
        "SLOP_CASH_SUPERVISOR_ARTIFACT",
      );
      const bytes = Buffer.from(value.base64, "base64");
      runnerAssert(
        bytes.toString("base64") === value.base64 &&
          bytes.length === artifact.bytes &&
          supervisorByteHash(bytes) === artifact.hash,
        "SLOP_CASH_SUPERVISOR_ARTIFACT",
      );
      reply.checkActive();
      return bytes;
    },
  };
}
export function createSupervisorRunnerService(
  options: Omit<Parameters<typeof createPrivateRunnerService>[0], "runtime"> & {
    supervisor: SupervisorRuntimeOptions;
  },
) {
  const { supervisor, ...service } = options;
  return createPrivateRunnerService({
    ...service,
    runtime: createSupervisorRuntime(supervisor),
  });
}
