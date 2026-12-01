import { createHash, sign, verify, type KeyObject } from "node:crypto";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import {
  closed,
  runnerAssert,
  runnerHashString,
  type RunnerJobManifest,
} from "./runner-contracts.ts";

import type {
  RunnerFinalUsage,
  RunnerResourceProfile,
} from "./runner-resources.ts";

export const SUPERVISOR_PROTOCOL =
  "spawn.slop-cash.isolated-supervisor.v1" as const;
export const SUPERVISOR_EXECUTION_PROTOCOL =
  "spawn.slop-cash.isolated-supervisor.v2" as const;
export type SupervisorProtocol =
  | typeof SUPERVISOR_PROTOCOL
  | typeof SUPERVISOR_EXECUTION_PROTOCOL;
export const SUPERVISOR_BILLING =
  "spawn.slop-cash.original-integrated-meter.v1" as const;
export type SupervisorAction =
  "submit" | "inspect" | "cancel" | "usage" | "artifact";
export interface SupervisorIdentity {
  host_identity_hash: string;
  account_identity_hash: string;
  pricing_identity_hash: string;
  qualification_hash: string;
}
export interface SupervisorScope extends SupervisorIdentity {
  job_key: string;
  effect_key: string;
  manifest_hash: string;
}
export interface SupervisorRequest {
  version: SupervisorProtocol;
  key_id: string;
  nonce: string;
  origin: string;
  method: "POST";
  path: string;
  scope: SupervisorScope;
  body_hash: string;
  body: { manifest: RunnerJobManifest; input: unknown };
}
export interface SupervisorResponse<T = SupervisorResult> {
  version: SupervisorProtocol;
  key_id: string;
  nonce: string;
  request_hash: string;
  scope: SupervisorScope;
  result: T;
}
export interface SignedSupervisor<T> {
  payload: T;
  signature: string;
}
export interface SupervisorArtifact {
  token: string;
  hash: string;
  bytes: number;
}
export interface SupervisorExecutionTermination {
  runtime_id: string;
  evidence_id: string;
  process_tree_empty: true;
}
export interface SupervisorTermination extends SupervisorExecutionTermination {
  meter_final: true;
}
export interface SupervisorObservation {
  runtime_id: string;
  state: "submitted" | "running" | "succeeded" | "failed" | "cancelled";
  output: SupervisorArtifact | null;
  logs: SupervisorArtifact | null;
  termination: SupervisorExecutionTermination | SupervisorTermination | null;
}
export interface SupervisorTombstone {
  tombstone_id: string;
  durable: true;
  prevents_late_submit: true;
  runtime_id: string | null;
}
export type SupervisorUsageResult =
  | { status: "absent" | "incomplete" | "unknown"; value: null }
  | {
      status: "final";
      value: {
        billing_scheme: typeof SUPERVISOR_BILLING;
        profile: RunnerResourceProfile;
        meter: RunnerFinalUsage;
        termination: SupervisorTermination;
        actual_cost_micro_usd: string;
        complete_original_cost: true;
        immutable_original: true;
      };
    };
export type SupervisorResult =
  | { status: "observed"; value: SupervisorObservation }
  | { status: "cancelled_before_start"; value: SupervisorTombstone }
  | SupervisorTombstone
  | SupervisorUsageResult
  | (SupervisorArtifact & { runtime_id: string; base64: string });
export const supervisorHash = (value: unknown) =>
  "sha256:" + createHash("sha256").update(canonical(value)).digest("hex");
export const supervisorByteHash = (value: Uint8Array) =>
  "sha256:" + createHash("sha256").update(value).digest("hex");
export function supervisorToken(value: unknown): string {
  runnerAssert(
    typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value),
    "SLOP_CASH_SUPERVISOR_TOKEN",
  );
  return value;
}
export function supervisorInteger(
  value: unknown,
  maximum = Number.MAX_SAFE_INTEGER,
): number {
  runnerAssert(
    Number.isSafeInteger(value) &&
      Number(value) >= 0 &&
      Number(value) <= maximum,
    "SLOP_CASH_SUPERVISOR_LIMIT",
  );
  return value as number;
}
export function supervisorScope(
  manifest: RunnerJobManifest,
  host: string,
): SupervisorScope {
  return {
    host_identity_hash: runnerHashString(host),
    account_identity_hash: manifest.authorization.account_identity_hash,
    pricing_identity_hash: manifest.authorization.pricing_identity_hash,
    qualification_hash: manifest.execution.qualification_hash,
    job_key: supervisorHash({ manifest }),
    effect_key: supervisorHash({
      account_identity_hash: manifest.authorization.account_identity_hash,
      effect_id: manifest.authorization.effect_id,
    }),
    manifest_hash: manifest.manifest_hash,
  };
}
export function signSupervisor<T>(
  payload: T,
  key: KeyObject,
): SignedSupervisor<T> {
  runnerAssert(
    key.type === "private" && key.asymmetricKeyType === "ed25519",
    "SLOP_CASH_SUPERVISOR_KEY",
  );
  return {
    payload,
    signature: sign(null, Buffer.from(canonical(payload)), key).toString(
      "base64",
    ),
  };
}
export function verifySupervisor(raw: unknown, key: KeyObject): unknown {
  const envelope = closed(raw, ["payload", "signature"]);
  runnerAssert(
    key.type === "public" &&
      key.asymmetricKeyType === "ed25519" &&
      typeof envelope.signature === "string" &&
      /^[A-Za-z0-9+/]{86}==$/.test(envelope.signature),
    "SLOP_CASH_SUPERVISOR_SIGNATURE",
  );
  const signature = Buffer.from(envelope.signature, "base64");
  runnerAssert(
    signature.length === 64 &&
      signature.toString("base64") === envelope.signature,
    "SLOP_CASH_SUPERVISOR_SIGNATURE",
  );
  runnerAssert(
    verify(null, Buffer.from(canonical(envelope.payload)), key, signature),
    "SLOP_CASH_SUPERVISOR_SIGNATURE",
  );
  return envelope.payload;
}
export function parseSupervisorTermination(
  raw: unknown,
  runtimeId: string,
): SupervisorTermination {
  const value = closed(raw, [
    "runtime_id",
    "evidence_id",
    "process_tree_empty",
    "meter_final",
  ]);
  runnerAssert(
    value.runtime_id === runtimeId &&
      value.process_tree_empty === true &&
      value.meter_final === true,
    "SLOP_CASH_SUPERVISOR_TERMINATION",
  );
  supervisorToken(value.evidence_id);
  return value as unknown as SupervisorTermination;
}
export function parseSupervisorExecutionTermination(
  raw: unknown,
  runtimeId: string,
): SupervisorExecutionTermination {
  const value = closed(raw, [
    "runtime_id", "evidence_id", "process_tree_empty",
  ]);
  runnerAssert(
    value.runtime_id === runtimeId && value.process_tree_empty === true,
    "SLOP_CASH_SUPERVISOR_TERMINATION",
  );
  supervisorToken(value.evidence_id);
  return value as unknown as SupervisorExecutionTermination;
}
export function supervisorProtocolPath(
  protocol: SupervisorProtocol,
  action: SupervisorAction,
): string {
  runnerAssert(
    protocol === SUPERVISOR_PROTOCOL || protocol === SUPERVISOR_EXECUTION_PROTOCOL,
    "SLOP_CASH_SUPERVISOR_VERSION",
  );
  return (protocol === SUPERVISOR_PROTOCOL ? "/v1/" : "/v2/") +
    "isolated-runner/" + action;
}
export function parseSupervisorArtifact(
  raw: unknown,
  maximum: number,
): SupervisorArtifact | null {
  if (raw === null) return null;
  const value = closed(raw, ["token", "hash", "bytes"]);
  return {
    token: supervisorToken(value.token),
    hash: runnerHashString(value.hash),
    bytes: supervisorInteger(value.bytes, maximum),
  };
}
export function parseSupervisorObservation(
  raw: unknown,
  manifest: RunnerJobManifest,
  protocol: SupervisorProtocol = SUPERVISOR_PROTOCOL,
): SupervisorObservation {
  runnerAssert(
    protocol === SUPERVISOR_PROTOCOL || protocol === SUPERVISOR_EXECUTION_PROTOCOL,
    "SLOP_CASH_SUPERVISOR_VERSION",
  );
  const value = closed(raw, [
    "runtime_id",
    "state",
    "output",
    "logs",
    "termination",
  ]);
  const runtime_id = supervisorToken(value.runtime_id);
  runnerAssert(
    ["submitted", "running", "succeeded", "failed", "cancelled"].includes(
      String(value.state),
    ),
    "SLOP_CASH_SUPERVISOR_STATE",
  );
  const terminal = ["succeeded", "failed", "cancelled"].includes(
    String(value.state),
  );
  const termination =
    value.termination === null
      ? null
      : protocol === SUPERVISOR_EXECUTION_PROTOCOL
        ? parseSupervisorExecutionTermination(value.termination, runtime_id)
        : parseSupervisorTermination(value.termination, runtime_id);
  runnerAssert(
    terminal ? termination !== null : termination === null,
    "SLOP_CASH_SUPERVISOR_TERMINATION",
  );
  const output = parseSupervisorArtifact(
    value.output,
    manifest.output.max_output_bytes,
  );
  runnerAssert(
    value.state !== "succeeded" || output !== null,
    "SLOP_CASH_SUPERVISOR_OUTPUT",
  );
  return {
    runtime_id,
    state: value.state as SupervisorObservation["state"],
    output,
    logs: parseSupervisorArtifact(value.logs, manifest.output.max_log_bytes),
    termination,
  };
}
export function parseSupervisorTombstone(raw: unknown): string | null {
  const value = closed(raw, [
    "tombstone_id",
    "durable",
    "prevents_late_submit",
    "runtime_id",
  ]);
  supervisorToken(value.tombstone_id);
  runnerAssert(
    value.durable === true && value.prevents_late_submit === true,
    "SLOP_CASH_SUPERVISOR_TOMBSTONE",
  );
  return value.runtime_id === null ? null : supervisorToken(value.runtime_id);
}
