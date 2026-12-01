import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import {
  REPOSITORY_SOURCE_PROFILE as PROFILE,
  acquisitionReceiptBody,
} from "../src/contracts.ts";
export const h = "sha256:" + "a".repeat(64),
  raw = "a".repeat(64),
  signal = new AbortController().signal;
const identity = {
  protocol: "spawn.slop-cash.source-acquisition.v1",
  implementation_sha256: raw,
  profile_hash: h,
};
export async function fixture() {
  const source = {
    archive: new Uint8Array([1]),
    files_manifest: new Uint8Array([2]),
  };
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
      sha256: (await runnerHash(String.fromCharCode(1))).slice(7),
      compressed_bytes: 1,
      expanded_bytes: 1,
      transport: "controlled_exact_archive",
    },
    source: {
      blob_count: 1,
      tree_count: 1,
      source_bytes: 1,
      files_manifest_sha256: (await runnerHash(String.fromCharCode(2))).slice(
        7,
      ),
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
  return { manifest, qualification, source };
}
