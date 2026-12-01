export type PnpWorkerVerdict = "accepted" | "rejected" | "refused" | "fault" | "cancelled";
export type PnpWorkerState = "queued" | "running" | "cancel_requested" | "completed" | "cancelled";

export interface PnpWorkerPins {
  base_sha: string;
  checker_sha256: string;
  verifier_sha256: string;
  guard_sha256: string;
  toolchain_sha256: string;
  lakefile_sha256: string;
  lake_manifest_sha256: string;
  mathlib_sha: string;
  image_sha256: string;
  command_profile: "pequalnp-official-check-v1";
}

export interface PnpProofManifest extends PnpWorkerPins {
  schema: "spawn.pnp.proof-manifest.v1";
  scope: string;
  attempt_id: string;
  gap_id: string;
  file: string;
  module: string;
  statement: string;
  statement_sha256: string;
  imports: string[];
}

export interface PnpWorkerDispatch {
  schema: "spawn.pnp.worker-check.v1";
  operation_id: string;
  manifest: PnpProofManifest;
  manifest_sha256: string;
  candidate_source: string;
  candidate_sha256: string;
}

export interface PnpWorkerLog {
  sha256: string;
  bytes: number;
  limit_bytes: number;
  truncated: boolean;
}

export interface PnpWorkerDependency {
  module: string;
  sha256: string;
}

export interface PnpWorkerReceipt extends PnpWorkerPins {
  schema: "spawn.pnp.worker-receipt.v1";
  check_id: string;
  operation_id: string;
  intent_sha256: string;
  manifest_sha256: string;
  scope: string;
  attempt_id: string;
  candidate_sha256: string;
  statement_sha256: string;
  verdict: PnpWorkerVerdict;
  reason: string;
  exit_code: number | null;
  signal: number | null;
  timed_out: boolean;
  output_limit_exceeded: boolean;
  inputs_unchanged: boolean;
  official_manifest: { rests_on: PnpWorkerDependency[]; defs: PnpWorkerDependency[] } | null;
  execution: "isolated-official" | "fixture";
  command: string[];
  limits: { cpu_count: number; memory_bytes: number; memory_swap_bytes: number; pids: number; wall_seconds: number; queue_seconds: number; output_bytes: number };
  stdout: PnpWorkerLog;
  stderr: PnpWorkerLog;
  created_at: string;
  started_at: string | null;
  finished_at: string;
  deadline_at: string | null;
  receipt_sha256: string;
}

export interface PnpWorkerSnapshot {
  schema: "spawn.pnp.worker-snapshot.v1";
  check_id: string;
  operation_id: string;
  intent_sha256: string;
  manifest_sha256: string;
  scope: string;
  attempt_id: string;
  candidate_sha256: string;
  state: PnpWorkerState;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  deadline_at: string | null;
  receipt: PnpWorkerReceipt | null;
}

export interface PnpWorkerCapabilities {
  schema: "spawn.pnp.worker-capabilities.v1";
  ready: boolean;
  provisioned: boolean;
  qualified: boolean;
  execution: "isolated-official" | "fixture";
  reason: string;
  checked_at: string;
  pins: PnpWorkerPins | null;
  source_verification: { path: string; sha256: string }[];
  image_verification: { id: string; rootless: boolean; profile_sha256: string } | null;
  qualification: { check_id: string; receipt_sha256: string; finished_at: string } | null;
  limits: { cpu_count: number; memory_bytes: number; memory_swap_bytes: number; pids: number; max_wall_seconds: number; queue_seconds: number; output_bytes: number; candidate_bytes: number };
}

export interface PnpWorkerPort {
  describe(): Promise<PnpWorkerCapabilities>;
  dispatch(input: PnpWorkerDispatch): Promise<PnpWorkerSnapshot>;
  read(checkId: string): Promise<PnpWorkerSnapshot>;
  recover(operationId: string): Promise<PnpWorkerSnapshot | null>;
  cancel(checkId: string, original?: PnpWorkerDispatch): Promise<PnpWorkerSnapshot>;
}

const workerProofFile = /^\/work\/base\/(lean\/PEqualNP\/Outside\/L_[a-z0-9_]+\.lean)(?![\s\S])/;
const workerDependencyModule = /^PEqualNP(?:\.[A-Za-z][A-Za-z0-9_]*)+(?![\s\S])/;
const workerDependencyHash = /^[a-f0-9]{64}(?![\s\S])/;
const checkerSeconds = new Set(["1200", "1440", "1680", "1920", "2160", "2400", "2640", "2700"]);

function validWorkerDependencies(value: unknown): value is PnpWorkerDependency[] {
  if (!Array.isArray(value) || value.length > 16384) return false;
  const seen = new Set<string>();
  return value.every((entry) => {
    if (!entry || typeof entry !== "object" ||
      typeof entry.module !== "string" || !workerDependencyModule.test(entry.module) ||
      typeof entry.sha256 !== "string" || !workerDependencyHash.test(entry.sha256) ||
      seen.has(entry.module)) return false;
    seen.add(entry.module);
    return true;
  });
}

/** Check retained evidence on both receipt intake and use from durable storage.
 * This is a consistency fence, not authentication or an independent Lean run. */
export function pnpWorkerVerdictHasEvidence(
  receipt: PnpWorkerReceipt,
  original?: Pick<PnpProofManifest, "file" | "module"> & { candidate_sha256: string },
): boolean {
  const accepted = receipt.verdict === "accepted";
  if (!accepted && receipt.verdict !== "rejected") return true;
  if (receipt.execution !== "isolated-official" || receipt.exit_code !== (accepted ? 0 : 1) ||
    receipt.signal !== null || receipt.timed_out !== false || receipt.output_limit_exceeded !== false ||
    receipt.inputs_unchanged !== true || receipt.stdout?.truncated !== false || receipt.stderr?.truncated !== false)
    return false;
  const command = receipt.command;
  if (!Array.isArray(command) || command.length !== 9 || command[0] !== "timeout" || command[1] !== "-k" ||
    command[2] !== "30" || !checkerSeconds.has(command[3]) || command[4] !== "node" ||
    command[5] !== "/work/base/tools/check-lean.mjs" || command[7] !== "/work/control/statement.txt" ||
    command[8] !== "check" || typeof command[6] !== "string") return false;
  const file = workerProofFile.exec(command[6])?.[1];
  if (!file || !workerDependencyHash.test(receipt.candidate_sha256)) return false;
  const module = file.slice("lean/".length, -".lean".length).replaceAll("/", ".");
  if (original && (original.file !== file || original.module !== module ||
    original.candidate_sha256 !== receipt.candidate_sha256)) return false;
  if (!accepted) return receipt.official_manifest === null;
  const dependencies = receipt.official_manifest;
  return !!dependencies &&
    validWorkerDependencies(dependencies.rests_on) && validWorkerDependencies(dependencies.defs) &&
    dependencies.rests_on.some((entry) => entry.module === module && entry.sha256 === receipt.candidate_sha256);
}
