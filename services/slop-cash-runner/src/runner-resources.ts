import { closed, runnerAssert, runnerHashString } from "./runner-contracts.ts";
export interface RunnerResourceProfile {
  account_ref: string;
  account_identity_hash: string;
  profile_id: string;
  qualification: "production_e02" | "synthetic_test";
  toolchain_hash: string;
  image_digest: string;
  dependency_manifest_hash: string;
  max_cpu_millis: number;
  max_wall_millis: number;
  max_memory_mb_millis: number;
  max_memory_bytes: number;
  max_disk_bytes: number;
  max_processes: number;
  max_output_bytes: number;
  max_log_bytes: number;
  price: {
    pricing_revision: string;
    base_micro_usd: string;
    cpu_micro_usd_per_second: string;
    memory_micro_usd_per_gb_second: string;
  };
  expires_at: number;
}
export interface RunnerUsage {
  cpu_millis: number;
  wall_millis: number;
  memory_mb_millis: number;
  output_bytes: number;
  log_bytes: number;
}
export interface RunnerFinalUsage {
  job_id: string;
  manifest_hash: string;
  runtime_id: string | null;
  receipt_id: string;
  usage: RunnerUsage;
  complete_original_provider_bill: true;
  evidence_hash: string;
}
export interface RunnerFinalBill {
  version: "spawn.repository-compute.final-bill.v1";
  manifest_hash: string;
  operation_hash: string;
  account_identity_hash: string;
  resource_profile_hash: string;
  pricing_identity_hash: string;
  provider_request_id: string | null;
  receipt_id: string;
  usage: RunnerUsage;
  actual_cost_micro_usd: string;
  complete_original_provider_bill: true;
  evidence_hash: string;
}
export function parseRunnerResourceProfile(
  raw: unknown,
): RunnerResourceProfile {
  const p = closed(raw, [
    "account_ref",
    "account_identity_hash",
    "profile_id",
    "qualification",
    "toolchain_hash",
    "image_digest",
    "dependency_manifest_hash",
    "max_cpu_millis",
    "max_wall_millis",
    "max_memory_mb_millis",
    "max_memory_bytes",
    "max_disk_bytes",
    "max_processes",
    "max_output_bytes",
    "max_log_bytes",
    "price",
    "expires_at",
  ]);
  for (const key of ["account_ref", "profile_id"])
    runnerAssert(
      typeof p[key] === "string" &&
        (p[key] as string).length > 0 &&
        (p[key] as string).length <= 512,
    );
  for (const key of [
    "account_identity_hash",
    "toolchain_hash",
    "image_digest",
    "dependency_manifest_hash",
  ])
    runnerHashString(p[key]);
  runnerAssert(
    p.qualification === "production_e02" ||
      p.qualification === "synthetic_test",
  );
  for (const key of [
    "max_cpu_millis",
    "max_wall_millis",
    "max_memory_mb_millis",
    "max_memory_bytes",
    "max_disk_bytes",
    "max_processes",
    "max_output_bytes",
    "max_log_bytes",
    "expires_at",
  ])
    runnerAssert(Number.isSafeInteger(p[key]) && Number(p[key]) > 0);
  const price = closed(p.price, [
    "pricing_revision",
    "base_micro_usd",
    "cpu_micro_usd_per_second",
    "memory_micro_usd_per_gb_second",
  ]);
  runnerAssert(
    typeof price.pricing_revision === "string" &&
      price.pricing_revision.length > 0 &&
      price.pricing_revision.length <= 512,
  );
  for (const key of [
    "base_micro_usd",
    "cpu_micro_usd_per_second",
    "memory_micro_usd_per_gb_second",
  ])
    runnerAssert(
      typeof price[key] === "string" &&
        /^(0|[1-9][0-9]{0,29})$/.test(price[key] as string),
    );
  return structuredClone(raw) as RunnerResourceProfile;
}
export function parseRunnerFinalUsage(raw: unknown): RunnerFinalUsage {
  const v = closed(raw, [
    "job_id",
    "manifest_hash",
    "runtime_id",
    "receipt_id",
    "usage",
    "complete_original_provider_bill",
    "evidence_hash",
  ]);
  runnerHashString(v.manifest_hash);
  runnerHashString(v.evidence_hash);
  for (const key of ["job_id", "receipt_id"])
    runnerAssert(
      typeof v[key] === "string" &&
        (v[key] as string).length > 0 &&
        (v[key] as string).length <= 512,
    );
  runnerAssert(
    v.complete_original_provider_bill === true &&
      (v.runtime_id === null ||
        (typeof v.runtime_id === "string" &&
          v.runtime_id.length > 0 &&
          v.runtime_id.length <= 512)),
  );
  const usage = closed(v.usage, [
    "cpu_millis",
    "wall_millis",
    "memory_mb_millis",
    "output_bytes",
    "log_bytes",
  ]);
  for (const value of Object.values(usage))
    runnerAssert(Number.isSafeInteger(value) && Number(value) >= 0);
  return structuredClone(raw) as RunnerFinalUsage;
}
export function runnerUsageCost(
  profile: RunnerResourceProfile,
  usage: RunnerUsage,
): string {
  const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
  return (
    BigInt(profile.price.base_micro_usd) +
    ceil(
      BigInt(usage.cpu_millis) * BigInt(profile.price.cpu_micro_usd_per_second),
      1000n,
    ) +
    ceil(
      BigInt(usage.memory_mb_millis) *
        BigInt(profile.price.memory_micro_usd_per_gb_second),
      1024000n,
    )
  ).toString();
}

/** Factual service-journal evidence. No runtime usage or provider bill is claimed. */
export interface RunnerNoDispatchProof {
  version: "spawn.repository-compute.no-dispatch-proof.v1";
  job_id: string;
  manifest_hash: string;
  operation_hash: string;
  effect_id: string;
  account_identity_hash: string;
  resource_profile_hash: string;
  pricing_identity_hash: string;
  provider_request_id: null;
  receipt_id: string;
  cancelled: true;
  dispatch_intent: false;
  tombstone_hash: string;
  evidence_hash: string;
}
export type RunnerSettlementEvidence = RunnerFinalBill | RunnerNoDispatchProof;
