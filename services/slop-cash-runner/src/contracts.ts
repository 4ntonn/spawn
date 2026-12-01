/** Source preparation only. These values never authorize repository commands,
 * a native effect, a lease, a charge, or a proof-verification result. */
export const REPOSITORY_SOURCE_PROFILE = {
  schema_version: "spawn.slop-cash.repository-source-profile.v1",
  repository: {
    repository_id: "1334780197",
    repository: "SlopDotCash/proximityprize",
    commit: "a15abf509f39bf87781119462b81d9c5e08a6848",
    tree: "f1b46359686d510c2463af3d4e3703286b1cfbd6",
  },
  toolchain: {
    path: "lean-toolchain",
    value: "leanprover/lean4:v4.35.0",
    sha256: "ca5f1f601d34c49079e38d7e7041eb0f2a9c227fbc1df0f404820069a052330c",
  },
  lock: {
    path: "lake-manifest.json",
    sha256: "0e1d0c890b7a1b895aeca7e7e9804ea55671e56b750ecc2c8173b58fe47f3900",
    package_count: 20,
  },
  command_inventory: [
    {
      path: "scripts/pg-warm.sh",
      sha256:
        "8022e606ad3c8660da80eecabb05601be74c504209b434d39c4b88d5f42b0b98",
    },
    {
      path: "scripts/pg-iterate.sh",
      sha256:
        "4289648bdbddede65054465cae01f5826b76aff425b9be804fabca08260e4722",
    },
    {
      path: "scripts/lake-locked.sh",
      sha256:
        "69d8f372cf89c4562991989c3d991307c00e5027f5231138419f66516322a9c6",
    },
    {
      path: "scripts/validate.sh",
      sha256:
        "49964834f3e4ce33011e8b52a5a55895f358b187c5998237ff0f797120923024",
    },
  ],
  unmaterialized_gitlinks: [
    {
      path: "external/zk-payments-confetti",
      commit: "0d13b4211cd6aa76111b8d7b5c9aeb9097cb6e7b",
    },
  ],
  acquisition_limits: {
    compressed_bytes: 64 * 1024 * 1024,
    expanded_bytes: 256 * 1024 * 1024,
    file_bytes: 8 * 1024 * 1024,
    members: 20_000,
    metadata_bytes: 8 * 1024 * 1024,
  },
  native_compute_authorization: null,
} as const;
function freezeProfile(value: object): void {
  for (const item of Object.values(value))
    if (item !== null && typeof item === "object") freezeProfile(item);
  Object.freeze(value);
}
freezeProfile(REPOSITORY_SOURCE_PROFILE);

export interface AcquisitionServiceIdentity {
  protocol: "spawn.slop-cash.source-acquisition.v1";
  implementation_sha256: string;
  profile_hash: string;
}
export interface RepositorySourcePin {
  repository_id: string;
  repository: string;
  commit: string;
  tree: string;
}
export interface RepositoryAcquisitionRequest {
  schema_version: "spawn.slop-cash.repository-acquisition-request.v1";
  preparation_id: string;
  request_hash: string;
  service_identity: AcquisitionServiceIdentity;
  repository: RepositorySourcePin;
}
export interface RepositoryAcquisitionReceipt {
  schema_version: "spawn.slop-cash.repository-acquisition-receipt.v1";
  preparation_id: string;
  request_hash: string;
  service_identity: AcquisitionServiceIdentity;
  repository: RepositorySourcePin;
  archive: {
    sha256: string;
    compressed_bytes: number;
    expanded_bytes: number;
    transport: "github_public_archive" | "controlled_exact_archive";
  };
  source: {
    blob_count: number;
    tree_count: number;
    source_bytes: number;
    files_manifest_sha256: string;
    git_tree_verified: true;
    retained: true;
  };
  toolchain: { path: "lean-toolchain"; value: string; sha256: string };
  command_inventory: Array<{
    path: string;
    sha256: string;
    execution_authorized: false;
  }>;
  dependencies: {
    lock_path: "lake-manifest.json";
    lock_sha256: string;
    package_count: number;
    acquired: false;
  };
  unmaterialized_gitlinks: Array<{ path: string; commit: string }>;
  repository_commands_executed: false;
  native_compute_authorization: null;
  receipt_hash: string;
}
export interface RepositoryAcquisitionObservation {
  schema_version: "spawn.slop-cash.repository-acquisition-observation.v1";
  preparation_id: string;
  request_hash: string;
  service_identity: AcquisitionServiceIdentity;
  state: "absent" | "pending" | "completed";
  resume_allowed: boolean;
  receipt: RepositoryAcquisitionReceipt | null;
}
/** Installed only by the trusted native host; never supplied by a public body. */
export interface RepositoryAcquisitionPort {
  readonly identity: AcquisitionServiceIdentity;
  acquire(
    request: RepositoryAcquisitionRequest,
    signal: AbortSignal,
  ): Promise<RepositoryAcquisitionReceipt>;
  reconcile(
    request: RepositoryAcquisitionRequest,
    signal: AbortSignal,
  ): Promise<RepositoryAcquisitionObservation>;
}

/** Read-only domain projection. A prepared source is still blocked from compute. */
export interface RepositoryPreparationView {
  preparation: {
    schema_version: "spawn.slop-cash.repository-preparation.v1";
    preparation_id: string;
    state: "source_pending" | "prepared_blocked";
    mission_id: string;
    room_id: string;
    room_revision: number;
    mission_revision: number;
    binding_hash: string;
    scope_hash: string;
    consent_hash: string;
    work: { work_id: string; revision: number; record_hash: string };
    input_manifest_hash: string;
    source_profile_hash: string;
    native_command_hash: string;
    request_hash: string;
    source_request: RepositoryAcquisitionRequest;
    source_receipt: RepositoryAcquisitionReceipt | null;
    created_at_ms: number;
    prepared_at_ms: number | null;
    native_compute_authorization: null;
    execution_admitted: false;
  };
  record_hash: string;
  binding_current: boolean;
  stale_reasons: string[];
  blockers: string[];
  capabilities: {
    execution: false;
    verification: false;
    publication: false;
    payment: false;
  };
}
export interface RepositoryPreparationPage {
  items: RepositoryPreparationView[];
  current_preparation: RepositoryPreparationView | null;
  next_after_sequence: number | null;
  availability: {
    fresh_preparation_enabled: boolean;
    service_configured: boolean;
    source_profile_supported: boolean;
  };
}

export class RepositoryAcquisitionError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 409) {
    super(code);
    this.name = "RepositoryAcquisitionError";
    this.code = code;
    this.status = status;
  }
}
export function acquisitionAssert(
  value: unknown,
  code: string,
  status = 409,
): asserts value {
  if (!value) throw new RepositoryAcquisitionError(code, status);
}
export function canonicalRepositoryData(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return "[" + value.map(canonicalRepositoryData).join(",") + "]";
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map(
        (key) =>
          JSON.stringify(key) +
          ":" +
          canonicalRepositoryData((value as Record<string, unknown>)[key]),
      )
      .join(",") +
    "}"
  );
}
function object(
  value: unknown,
  keys: readonly string[],
): Record<string, unknown> {
  acquisitionAssert(
    value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)),
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  const descriptors = Object.getOwnPropertyDescriptors(value);
  acquisitionAssert(
    Object.keys(descriptors).sort().join("|") === [...keys].sort().join("|") &&
      Object.values(descriptors).every((item) => "value" in item),
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  return value as Record<string, unknown>;
}
function sha(value: unknown, prefixed = false): string {
  acquisitionAssert(
    typeof value === "string" &&
      value.length === (prefixed ? 71 : 64) &&
      (prefixed ? /^sha256:[a-f0-9]{64}$/ : /^[a-f0-9]{64}$/).test(value),
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  return value;
}
function count(value: unknown, max: number): number {
  acquisitionAssert(
    typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= max,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  return value;
}
export function preparationId(value: unknown): string {
  acquisitionAssert(
    typeof value === "string" &&
      /^slop_preparation_[a-f0-9]{32}$(?![\s\S])/.test(value),
    "SLOP_CASH_PREPARATION_INVALID",
  );
  return value;
}
export function parseAcquisitionIdentity(
  raw: unknown,
): AcquisitionServiceIdentity {
  const value = object(raw, [
    "protocol",
    "implementation_sha256",
    "profile_hash",
  ]);
  acquisitionAssert(
    value.protocol === "spawn.slop-cash.source-acquisition.v1",
    "SLOP_CASH_ACQUISITION_IDENTITY",
  );
  return {
    protocol: value.protocol,
    implementation_sha256: sha(value.implementation_sha256),
    profile_hash: sha(value.profile_hash, true),
  };
}
export function parseRepositorySourcePin(raw: unknown): RepositorySourcePin {
  const value = object(raw, ["repository_id", "repository", "commit", "tree"]);
  acquisitionAssert(
    canonicalRepositoryData(value) ===
      canonicalRepositoryData(REPOSITORY_SOURCE_PROFILE.repository),
    "SLOP_CASH_REPOSITORY_PROFILE_UNAVAILABLE",
    503,
  );
  return { ...REPOSITORY_SOURCE_PROFILE.repository };
}
export function parseAcquisitionRequest(
  raw: unknown,
): RepositoryAcquisitionRequest {
  const value = object(raw, [
    "schema_version",
    "preparation_id",
    "request_hash",
    "service_identity",
    "repository",
  ]);
  acquisitionAssert(
    value.schema_version ===
      "spawn.slop-cash.repository-acquisition-request.v1",
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  return {
    schema_version: value.schema_version,
    preparation_id: preparationId(value.preparation_id),
    request_hash: sha(value.request_hash, true),
    service_identity: parseAcquisitionIdentity(value.service_identity),
    repository: parseRepositorySourcePin(value.repository),
  };
}
export function acquisitionReceiptBody(receipt: RepositoryAcquisitionReceipt) {
  const { receipt_hash: _hash, ...body } = receipt;
  return body;
}
export function parseAcquisitionReceipt(
  raw: unknown,
): RepositoryAcquisitionReceipt {
  const value = object(raw, [
    "schema_version",
    "preparation_id",
    "request_hash",
    "service_identity",
    "repository",
    "archive",
    "source",
    "toolchain",
    "command_inventory",
    "dependencies",
    "unmaterialized_gitlinks",
    "repository_commands_executed",
    "native_compute_authorization",
    "receipt_hash",
  ]);
  acquisitionAssert(
    value.schema_version ===
      "spawn.slop-cash.repository-acquisition-receipt.v1" &&
      value.repository_commands_executed === false &&
      value.native_compute_authorization === null,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  const archive = object(value.archive, [
    "sha256",
    "compressed_bytes",
    "expanded_bytes",
    "transport",
  ]);
  acquisitionAssert(
    archive.transport === "github_public_archive" ||
      archive.transport === "controlled_exact_archive",
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  const source = object(value.source, [
    "blob_count",
    "tree_count",
    "source_bytes",
    "files_manifest_sha256",
    "git_tree_verified",
    "retained",
  ]);
  acquisitionAssert(
    source.git_tree_verified === true && source.retained === true,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  const toolchain = object(value.toolchain, ["path", "value", "sha256"]);
  acquisitionAssert(
    canonicalRepositoryData(toolchain) ===
      canonicalRepositoryData(REPOSITORY_SOURCE_PROFILE.toolchain),
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  acquisitionAssert(
    Array.isArray(value.command_inventory) &&
      value.command_inventory.length ===
        REPOSITORY_SOURCE_PROFILE.command_inventory.length,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  const commands = value.command_inventory.map((rawCommand, i) => {
    const command = object(rawCommand, [
        "path",
        "sha256",
        "execution_authorized",
      ]),
      expected = REPOSITORY_SOURCE_PROFILE.command_inventory[i];
    acquisitionAssert(
      command.path === expected.path &&
        command.sha256 === expected.sha256 &&
        command.execution_authorized === false,
      "SLOP_CASH_ACQUISITION_INVALID",
    );
    return { ...expected, execution_authorized: false as const };
  });
  const dependencies = object(value.dependencies, [
    "lock_path",
    "lock_sha256",
    "package_count",
    "acquired",
  ]);
  acquisitionAssert(
    dependencies.lock_path === REPOSITORY_SOURCE_PROFILE.lock.path &&
      dependencies.lock_sha256 === REPOSITORY_SOURCE_PROFILE.lock.sha256 &&
      dependencies.package_count ===
        REPOSITORY_SOURCE_PROFILE.lock.package_count &&
      dependencies.acquired === false,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  acquisitionAssert(
    Array.isArray(value.unmaterialized_gitlinks) &&
      value.unmaterialized_gitlinks.length === 1,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  const gitlink = object(value.unmaterialized_gitlinks[0], ["path", "commit"]);
  acquisitionAssert(
    canonicalRepositoryData(gitlink) ===
      canonicalRepositoryData(
        REPOSITORY_SOURCE_PROFILE.unmaterialized_gitlinks[0],
      ),
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  return {
    schema_version: value.schema_version,
    preparation_id: preparationId(value.preparation_id),
    request_hash: sha(value.request_hash, true),
    service_identity: parseAcquisitionIdentity(value.service_identity),
    repository: parseRepositorySourcePin(value.repository),
    archive: {
      sha256: sha(archive.sha256),
      compressed_bytes: count(
        archive.compressed_bytes,
        REPOSITORY_SOURCE_PROFILE.acquisition_limits.compressed_bytes,
      ),
      expanded_bytes: count(
        archive.expanded_bytes,
        REPOSITORY_SOURCE_PROFILE.acquisition_limits.expanded_bytes,
      ),
      transport: archive.transport,
    },
    source: {
      blob_count: count(
        source.blob_count,
        REPOSITORY_SOURCE_PROFILE.acquisition_limits.members,
      ),
      tree_count: count(
        source.tree_count,
        REPOSITORY_SOURCE_PROFILE.acquisition_limits.members,
      ),
      source_bytes: count(
        source.source_bytes,
        REPOSITORY_SOURCE_PROFILE.acquisition_limits.expanded_bytes,
      ),
      files_manifest_sha256: sha(source.files_manifest_sha256),
      git_tree_verified: true,
      retained: true,
    },
    toolchain: { ...REPOSITORY_SOURCE_PROFILE.toolchain },
    command_inventory: commands,
    dependencies: {
      lock_path: "lake-manifest.json",
      lock_sha256: REPOSITORY_SOURCE_PROFILE.lock.sha256,
      package_count: REPOSITORY_SOURCE_PROFILE.lock.package_count,
      acquired: false,
    },
    unmaterialized_gitlinks:
      REPOSITORY_SOURCE_PROFILE.unmaterialized_gitlinks.map((item) => ({
        ...item,
      })),
    repository_commands_executed: false,
    native_compute_authorization: null,
    receipt_hash: sha(value.receipt_hash, true),
  };
}
export function parseAcquisitionObservation(
  raw: unknown,
): RepositoryAcquisitionObservation {
  const value = object(raw, [
    "schema_version",
    "preparation_id",
    "request_hash",
    "service_identity",
    "state",
    "resume_allowed",
    "receipt",
  ]);
  acquisitionAssert(
    value.schema_version ===
      "spawn.slop-cash.repository-acquisition-observation.v1" &&
      ["absent", "pending", "completed"].includes(String(value.state)) &&
      typeof value.resume_allowed === "boolean",
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  const state = value.state as RepositoryAcquisitionObservation["state"];
  acquisitionAssert(
    state === "completed"
      ? value.receipt !== null && !value.resume_allowed
      : value.receipt === null,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  acquisitionAssert(
    state !== "absent" || value.resume_allowed,
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  return {
    schema_version: value.schema_version,
    preparation_id: preparationId(value.preparation_id),
    request_hash: sha(value.request_hash, true),
    service_identity: parseAcquisitionIdentity(value.service_identity),
    state,
    resume_allowed: value.resume_allowed,
    receipt:
      value.receipt === null ? null : parseAcquisitionReceipt(value.receipt),
  };
}
