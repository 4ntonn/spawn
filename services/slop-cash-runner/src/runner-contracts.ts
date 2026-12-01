/** Private host protocol. These bindings describe authority; they do not grant it. */
// @ts-ignore Node24 loads this shared source directly; Worker bundlers resolve it too.
import * as acquisitionContracts from "./contracts.ts";
const {
  canonicalRepositoryData,
  parseAcquisitionRequest,
  parseAcquisitionReceipt,
} = acquisitionContracts;
type RepositoryAcquisitionRequest =
  acquisitionContracts.RepositoryAcquisitionRequest;
type RepositoryAcquisitionReceipt =
  acquisitionContracts.RepositoryAcquisitionReceipt;
export const RUNNER_PROTOCOL = "spawn.slop-cash.runner-job.v1" as const;
export interface RunnerJobManifest {
  schema_version: typeof RUNNER_PROTOCOL;
  job_id: string;
  source: {
    request: RepositoryAcquisitionRequest;
    receipt: RepositoryAcquisitionReceipt;
  };
  scope: {
    owner_id: string;
    project_id: string;
    mission_id: string;
    work_id: string;
    work_revision: number;
    work_record_hash: string;
    input_manifest_hash: string;
  };
  authorization: {
    operation_hash: string;
    accepted_root_id: string;
    accepted_leaf_id: string;
    account_identity_hash: string;
    pricing_identity_hash: string;
    accepted_root_hash: string;
    accepted_leaf_hash: string;
    final_quote_hash: string;
    policy_hash: string;
    funding_policy_hash: string;
    funded_operation_id: string;
    effect_id: string;
    reservation_id: string;
  };
  lease: {
    lease_id: string;
    generation: number;
    dispatch_deadline_ms: number;
    finish_deadline_ms: number;
  };
  execution: {
    command: string[];
    toolchain_hash: string;
    image_digest: string;
    dependency_manifest_hash: string;
    resource_profile_hash: string;
    qualification_hash: string;
  };
  output: {
    schema_hash: string;
    max_output_bytes: number;
    max_log_bytes: number;
  };
  manifest_hash: string;
}
export type RunnerState =
  "pending" | "submitted" | "running" | "succeeded" | "failed" | "cancelled";
export interface RunnerReceipt {
  schema_version: "spawn.slop-cash.runner-receipt.v1";
  job_id: string;
  manifest_hash: string;
  state: RunnerState;
  runtime_id: string | null;
  output_hash: string | null;
  output_bytes: number;
  log_hash: string | null;
  log_bytes: number;
  observed_at_ms: number;
  cancellation_requested: boolean;
  late_result: boolean;
  receipt_hash: string;
}
export interface RunnerPort {
  submitRunnerJob(
    manifest: RunnerJobManifest,
    signal: AbortSignal,
  ): Promise<RunnerReceipt>;
  reconcileRunnerJob(
    manifest: RunnerJobManifest,
    signal: AbortSignal,
  ): Promise<RunnerReceipt | null>;
  cancelRunnerJob(
    manifest: RunnerJobManifest,
    signal: AbortSignal,
  ): Promise<RunnerReceipt>;
  inspectRunnerJob(manifest: RunnerJobManifest): Promise<RunnerReceipt | null>;
}
export class RunnerError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
    this.name = "RunnerError";
  }
}
export function runnerAssert(
  value: unknown,
  code = "SLOP_CASH_RUNNER_INVALID",
): asserts value {
  if (!value) throw new RunnerError(code);
}
export function closed(
  value: unknown,
  keys: string[],
): Record<string, unknown> {
  runnerAssert(
    value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  );
  const descriptors = Object.getOwnPropertyDescriptors(value);
  runnerAssert(
    Reflect.ownKeys(value).length === keys.length &&
      Object.keys(descriptors).sort().join("|") ===
        [...keys].sort().join("|") &&
      Object.values(descriptors).every((d) => "value" in d),
  );
  return value as Record<string, unknown>;
}
export function runnerHashString(value: unknown): string {
  runnerAssert(
    typeof value === "string" &&
      /^sha256:[a-f0-9]{64}$/.test(value) &&
      value.length === 71,
  );
  return value;
}
function string(value: unknown): string {
  runnerAssert(
    typeof value === "string" &&
      value.length > 0 &&
      value.length <= 512 &&
      !/[\u0000-\u001f\u007f]/.test(value),
  );
  return value;
}
function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  runnerAssert(
    Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= max,
  );
  return value as number;
}
export function runnerManifestBody(manifest: RunnerJobManifest) {
  const { manifest_hash: _, ...body } = manifest;
  return body;
}
export function runnerManifestIntentBody(manifest: RunnerJobManifest) {
  const { authorization: _, manifest_hash: __, ...body } = manifest;
  return body;
}
export async function runnerManifestIntentHash(manifest: RunnerJobManifest) {
  return runnerHash(runnerManifestIntentBody(manifest));
}
export function runnerReceiptBody(receipt: RunnerReceipt) {
  const { receipt_hash: _, ...body } = receipt;
  return body;
}
/** Matches backend common.hash: strings are raw UTF-8, other values canonical JSON. */
export async function runnerHash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(
    typeof value === "string" ? value : canonicalRepositoryData(value),
  );
  return (
    "sha256:" +
    Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("")
  );
}
export function parseRunnerJobManifest(raw: unknown): RunnerJobManifest {
  const v = closed(raw, [
    "schema_version",
    "job_id",
    "source",
    "scope",
    "authorization",
    "lease",
    "execution",
    "output",
    "manifest_hash",
  ]);
  runnerAssert(v.schema_version === RUNNER_PROTOCOL);
  const s = closed(v.source, ["request", "receipt"]);
  const source = {
    request: parseAcquisitionRequest(s.request),
    receipt: parseAcquisitionReceipt(s.receipt),
  };
  runnerAssert(
    source.request.preparation_id === source.receipt.preparation_id &&
      source.request.request_hash === source.receipt.request_hash &&
      canonicalRepositoryData(source.request.service_identity) ===
        canonicalRepositoryData(source.receipt.service_identity) &&
      canonicalRepositoryData(source.request.repository) ===
        canonicalRepositoryData(source.receipt.repository),
  );
  const p = closed(v.scope, [
    "owner_id",
    "project_id",
    "mission_id",
    "work_id",
    "work_revision",
    "work_record_hash",
    "input_manifest_hash",
  ]);
  const a = closed(v.authorization, [
    "operation_hash",
    "accepted_root_id",
    "accepted_leaf_id",
    "account_identity_hash",
    "pricing_identity_hash",
    "accepted_root_hash",
    "accepted_leaf_hash",
    "final_quote_hash",
    "policy_hash",
    "funding_policy_hash",
    "funded_operation_id",
    "effect_id",
    "reservation_id",
  ]);
  const l = closed(v.lease, [
    "lease_id",
    "generation",
    "dispatch_deadline_ms",
    "finish_deadline_ms",
  ]);
  const e = closed(v.execution, [
    "command",
    "toolchain_hash",
    "image_digest",
    "dependency_manifest_hash",
    "resource_profile_hash",
    "qualification_hash",
  ]);
  runnerAssert(
    Array.isArray(e.command) && e.command.length > 0 && e.command.length <= 32,
  );
  const o = closed(v.output, [
    "schema_hash",
    "max_output_bytes",
    "max_log_bytes",
  ]);
  const result: RunnerJobManifest = {
    schema_version: RUNNER_PROTOCOL,
    job_id: string(v.job_id),
    source,
    scope: {
      owner_id: string(p.owner_id),
      project_id: string(p.project_id),
      mission_id: string(p.mission_id),
      work_id: string(p.work_id),
      work_revision: integer(p.work_revision),
      work_record_hash: runnerHashString(p.work_record_hash),
      input_manifest_hash: runnerHashString(p.input_manifest_hash),
    },
    authorization: {
      operation_hash: runnerHashString(a.operation_hash),
      accepted_root_id: string(a.accepted_root_id),
      accepted_leaf_id: string(a.accepted_leaf_id),
      account_identity_hash: runnerHashString(a.account_identity_hash),
      pricing_identity_hash: runnerHashString(a.pricing_identity_hash),
      accepted_root_hash: runnerHashString(a.accepted_root_hash),
      accepted_leaf_hash: runnerHashString(a.accepted_leaf_hash),
      final_quote_hash: runnerHashString(a.final_quote_hash),
      policy_hash: runnerHashString(a.policy_hash),
      funding_policy_hash: runnerHashString(a.funding_policy_hash),
      funded_operation_id: string(a.funded_operation_id),
      effect_id: string(a.effect_id),
      reservation_id: string(a.reservation_id),
    },
    lease: {
      lease_id: string(l.lease_id),
      generation: integer(l.generation),
      dispatch_deadline_ms: integer(l.dispatch_deadline_ms),
      finish_deadline_ms: integer(l.finish_deadline_ms),
    },
    execution: {
      command: e.command.map(string),
      toolchain_hash: runnerHashString(e.toolchain_hash),
      image_digest: runnerHashString(e.image_digest),
      dependency_manifest_hash: runnerHashString(e.dependency_manifest_hash),
      resource_profile_hash: runnerHashString(e.resource_profile_hash),
      qualification_hash: runnerHashString(e.qualification_hash),
    },
    output: {
      schema_hash: runnerHashString(o.schema_hash),
      max_output_bytes: integer(o.max_output_bytes, 16 * 1024 * 1024),
      max_log_bytes: integer(o.max_log_bytes, 1024 * 1024),
    },
    manifest_hash: runnerHashString(v.manifest_hash),
  };
  runnerAssert(
    result.lease.generation > 0 &&
      result.lease.finish_deadline_ms > result.lease.dispatch_deadline_ms &&
      result.output.max_output_bytes > 0,
  );
  return result;
}
export function parseRunnerReceipt(raw: unknown): RunnerReceipt {
  const v = closed(raw, [
    "schema_version",
    "job_id",
    "manifest_hash",
    "state",
    "runtime_id",
    "output_hash",
    "output_bytes",
    "log_hash",
    "log_bytes",
    "observed_at_ms",
    "cancellation_requested",
    "late_result",
    "receipt_hash",
  ]);
  runnerAssert(
    v.schema_version === "spawn.slop-cash.runner-receipt.v1" &&
      [
        "pending",
        "submitted",
        "running",
        "succeeded",
        "failed",
        "cancelled",
      ].includes(String(v.state)) &&
      typeof v.cancellation_requested === "boolean" &&
      typeof v.late_result === "boolean",
  );
  const receipt: RunnerReceipt = {
    schema_version: v.schema_version,
    job_id: string(v.job_id),
    manifest_hash: runnerHashString(v.manifest_hash),
    state: v.state as RunnerState,
    runtime_id: v.runtime_id === null ? null : string(v.runtime_id),
    output_hash:
      v.output_hash === null ? null : runnerHashString(v.output_hash),
    output_bytes: integer(v.output_bytes, 16 * 1024 * 1024),
    log_hash: v.log_hash === null ? null : runnerHashString(v.log_hash),
    log_bytes: integer(v.log_bytes, 1024 * 1024),
    observed_at_ms: integer(v.observed_at_ms),
    cancellation_requested: v.cancellation_requested,
    late_result: v.late_result,
    receipt_hash: runnerHashString(v.receipt_hash),
  };
  runnerAssert(
    (receipt.output_hash !== null || receipt.output_bytes === 0) &&
      (receipt.log_hash !== null || receipt.log_bytes === 0) &&
      (receipt.state !== "succeeded" || receipt.output_hash !== null) &&
      (!receipt.cancellation_requested || receipt.state === "cancelled") &&
      (!receipt.late_result || receipt.state === "cancelled"),
  );
  return receipt;
}
