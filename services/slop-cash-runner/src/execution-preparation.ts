import { lockedLakePackages } from "./lake-lock.ts";
import { REPOSITORY_SOURCE_PROFILE as PROFILE } from "./contracts.ts";
import type { SourceFileIdentity } from "./acquisition.ts";
import type { PreparedSourceBytes } from "./prepared-source.ts";
import {
  parseRunnerJobManifest,
  runnerAssert,
  runnerHash,
  type RunnerJobManifest,
} from "./runner-contracts.ts";
import {
  assertVerifiedPreparedSource,
  verifyPreparedSource,
  type VerifiedPreparedSource,
} from "./source-materializer.ts";

const reviewedSource = {
  ".gitmodules":
    "d05c4f1094998a8106c8bb572b492d5c60d489bb3c69b38aeb89aa72e6d4df8c",
  "lakefile.toml":
    "186debdfb1d654058c520c16a6c54ca500e532bed4d2eaf9d8a33eaceeb13ad1",
  "scripts/requirements-validation.txt":
    "c382ba45944dac109a1626e2245f1136d08eae161677463c5567a255717cd4a5",
} as const;

const lakePathRule = {
  toolchain: "leanprover/lean4:v4.35.0",
  rule: "packagesDir / PackageEntry.name.toString(escape := false) / subDir",
  quoted_name_mapping: { "«doc-gen4»": "doc-gen4" },
  upstream_sources: [
    {
      path: "src/lake/Lake/Load/Manifest.lean",
      git_blob_sha: "6446248a613a46212df4df633dcc5e7e12ed94ba",
      url: "https://github.com/leanprover/lean4/blob/v4.35.0/src/lake/Lake/Load/Manifest.lean",
    },
    {
      path: "src/lake/Lake/Load/Materialize.lean",
      git_blob_sha: "a5e833d3892c8335cb172be435f416e50f80a30c",
      url: "https://github.com/leanprover/lean4/blob/v4.35.0/src/lake/Lake/Load/Materialize.lean",
    },
    {
      path: "src/Lean/Data/Json/FromToJson/Basic.lean",
      git_blob_sha: "2b2815f5d412cd0ece92838b0a2b0267ddd563d0",
      url: "https://github.com/leanprover/lean4/blob/v4.35.0/src/Lean/Data/Json/FromToJson/Basic.lean",
    },
    {
      path: "src/Init/Meta/Defs.lean",
      git_blob_sha: "3676599c6dba9924286e3505e8f44355c9290e62",
      url: "https://github.com/leanprover/lean4/blob/v4.35.0/src/Init/Meta/Defs.lean",
    },
  ],
} as const;

const vcvioMetadata = {
  repository: "Verified-zkEVM/VCVio",
  revision: "9054989327a7185ff19ef9ff0f119cccea479501",
  gitmodules: {
    git_blob_sha: "7f05c7ec57d81202854f64802f9934297b1a3017",
    url: "https://github.com/Verified-zkEVM/VCVio/blob/9054989327a7185ff19ef9ff0f119cccea479501/.gitmodules",
  },
  lakefile: {
    git_blob_sha: "fd6126c36512fe51e24f391f3cb2bc1162e9133e",
    url: "https://github.com/Verified-zkEVM/VCVio/blob/9054989327a7185ff19ef9ff0f119cccea479501/lakefile.lean",
  },
  gitlinks_url:
    "https://api.github.com/repos/Verified-zkEVM/VCVio/git/trees/9054989327a7185ff19ef9ff0f119cccea479501?recursive=1",
  gitlinks: [
    {
      path: "third_party/c-fn-dsa",
      url: "https://github.com/pornin/c-fn-dsa.git",
      revision: "33026d4d2734049a23f065f77eea11c35de58d76",
    },
    {
      path: "third_party/mldsa-native",
      url: "https://github.com/pq-code-package/mldsa-native.git",
      revision: "db65535319d9750d75d34c6d170677415f9d2c46",
    },
    {
      path: "third_party/mlkem-native",
      url: "https://github.com/pq-code-package/mlkem-native.git",
      revision: "d2cae2be522a67bfae26100fdb520576f1b2ef90",
    },
  ],
} as const;

function freeze<T extends object>(value: T): T {
  for (const item of Object.values(value))
    if (item !== null && typeof item === "object") freeze(item);
  return Object.freeze(value);
}

function requirement<T>(
  evidence: SourceFileIdentity[],
  specification: T,
  reason: string,
) {
  return { status: "unresolved" as const, evidence, specification, reason };
}

function commandForPreparation(
  command: string[],
  files: ReadonlyMap<string, SourceFileIdentity>,
) {
  const [script, ...args] = command;
  runnerAssert(
    PROFILE.command_inventory.some((entry) => entry.path === script),
    "SLOP_CASH_PREPARATION_COMMAND_UNSUPPORTED",
  );
  let supported = false;
  if (script === "scripts/validate.sh")
    supported = args.length === 0 || (args.length === 1 && args[0] === "--axioms");
  if (script === "scripts/pg-warm.sh") supported = args.length === 0;
  if (script === "scripts/lake-locked.sh")
    supported = args.length === 1 && ["build", "test"].includes(args[0]);
  if (script === "scripts/pg-iterate.sh") {
    const path = args[0] === "-q" ? args[1] : args[0];
    supported =
      args.length === (args[0] === "-q" ? 2 : 1) &&
      typeof path === "string" &&
      /^[A-Za-z0-9_/.-]+\.lean$/.test(path) &&
      ["100644", "100755"].includes(files.get(path)?.mode ?? "");
  }
  runnerAssert(supported, "SLOP_CASH_PREPARATION_COMMAND_UNSUPPORTED");
  return {
    argv: [...command],
    working_directory: "job_checkout_root" as const,
    execution_authorized: false as const,
  };
}

export async function buildExecutionPreparationPlan(input: {
  manifest: RunnerJobManifest;
  source: PreparedSourceBytes;
}) {
  const manifest = parseRunnerJobManifest(input.manifest);
  const verifiedSource = verifyPreparedSource(manifest, input.source);
  return buildExecutionPreparationPlanFromVerified({ manifest, verifiedSource });
}

export async function buildExecutionPreparationPlanFromVerified(input: {
  manifest: RunnerJobManifest;
  verifiedSource: VerifiedPreparedSource;
}) {
  const manifest = parseRunnerJobManifest(input.manifest);
  const source = input.verifiedSource;
  assertVerifiedPreparedSource(manifest, source);
  const files = new Map(source.files.map((file) => [file.path, file]));
  const evidence = (...paths: string[]) =>
    [...new Set(paths)].sort().map((path) => {
      const file = files.get(path);
      runnerAssert(
        file && ["100644", "100755"].includes(file.mode),
        "SLOP_CASH_PREPARATION_EVIDENCE_MISSING",
      );
      return { ...file };
    });
  const read = (path: string, expected?: string) => {
    const [file] = evidence(path);
    runnerAssert(
      expected === undefined || file.sha256 === expected,
      "SLOP_CASH_PREPARATION_SOURCE_HASH",
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(source.readFile(path));
  };
  const command = commandForPreparation(manifest.execution.command, files);
  for (const [path, hash] of Object.entries(reviewedSource)) read(path, hash);
  for (const entry of PROFILE.command_inventory) read(entry.path, entry.sha256);
  const toolchain = read(PROFILE.toolchain.path, PROFILE.toolchain.sha256).trim();
  runnerAssert(
    toolchain === PROFILE.toolchain.value,
    "SLOP_CASH_PREPARATION_TOOLCHAIN",
  );
  const packages = lockedLakePackages(source).map((entry) => ({
    ...entry, evidence: evidence(PROFILE.lock.path), materialized_verified: false as const,
  }));
  const mathlib = packages.find((entry) => entry.name === "mathlib");
  const vcvio = packages.find((entry) => entry.name === "VCVio");
  runnerAssert(
    mathlib && vcvio && vcvio.rev === vcvioMetadata.revision,
    "SLOP_CASH_PREPARATION_LOCK_UNSUPPORTED",
  );
  const pythonPins = read("scripts/requirements-validation.txt")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => {
      const match = /^([A-Za-z0-9_.-]+)==([A-Za-z0-9_.+-]+)$/.exec(line);
      runnerAssert(match, "SLOP_CASH_PREPARATION_PYTHON_REQUIREMENTS");
      return { name: match[1], version: match[2] };
    });
  const modules = /^MODS=\(\n([\s\S]+?)^\)$/m
    .exec(read("scripts/pg-warm.sh"))?.[1]
    .trim().split(/\s+/);
  runnerAssert(
    modules?.length === 9 &&
      modules.every((name) => /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/.test(name)),
    "SLOP_CASH_PREPARATION_WARM_MODULES",
  );
  const warmModules = modules.map((name) => ({
    name,
    evidence: evidence("scripts/pg-warm.sh", name.replaceAll(".", "/") + ".lean"),
    compiled_artifacts_verified: false as const,
  }));
  const rootGitlink = PROFILE.unmaterialized_gitlinks[0];
  const gitlinkUrl = /^\s*url\s*=\s*(https:\/\/github\.com\/[^\s]+)\s*$/m
    .exec(read(".gitmodules"))?.[1];
  runnerAssert(gitlinkUrl, "SLOP_CASH_PREPARATION_GITMODULES");
  const inventoryPaths = PROFILE.command_inventory.map((entry) => entry.path);
  const requirements = {
    lake_packages: requirement(
      evidence(PROFILE.lock.path, PROFILE.toolchain.path),
      { packages, path_rule: lakePathRule, dependency_build_configuration_reviewed: false },
      "Every locked checkout, its exact Git objects, build configuration and transitive native inputs still need acquisition and verification.",
    ),
    root_gitlink: requirement(
      evidence(".gitmodules"),
      { ...rootGitlink, url: gitlinkUrl, recursively_materialized_verified: false },
      "The approved external/zk-payments-confetti gitlink is an empty source placeholder. Its pinned tree and recursive submodules are not prepared.",
    ),
    recursive_gitlinks: requirement(
      evidence(PROFILE.lock.path, ".gitmodules", "scripts/validate.sh"),
      {
        inventory_roots: [rootGitlink.path, ...packages.map((entry) => entry.checkout_path)],
        reviewed_upstream_metadata: vcvioMetadata,
        known_vcvio_gitlinks: vcvioMetadata.gitlinks.map((entry) => ({
          ...entry,
          checkout_path: vcvio.checkout_path + "/" + entry.path,
          materialized_verified: false,
        })),
        recursive_inventory_complete: false,
        recursive_contents_verified: false,
      },
      "validate.sh runs Git submodule initialization recursively for VCVio. The known child pins do not prove the recursive closure of those children, other Lake packages, or the root gitlink.",
    ),
    git_metadata: requirement(
      evidence(".gitmodules", PROFILE.lock.path, "scripts/lake-locked.sh", "scripts/validate.sh", "scripts/check-layout.py"),
      {
        root_commit: PROFILE.repository.commit,
        root_tree: PROFILE.repository.tree,
        package_heads: packages.map((entry) => ({ path: entry.checkout_path, revision: entry.rev })),
        required_operations: ["git rev-parse --show-toplevel", "git rev-parse HEAD", "git ls-files -z", "git submodule update --init --recursive --quiet"],
        required_metadata: ["original commit and tree objects", "matching HEAD and index", "exact gitlinks and submodule metadata", "pinned remote URLs without credentials"],
        fabricated_commit_or_head_allowed: false,
        metadata_prepared_verified: false,
      },
      "Archive verification supplies source bytes, not truthful Git repositories. Git checks and submodule commands require verified metadata for the root, package checkouts and recursive submodules.",
    ),
    lean_toolchain: requirement(
      evidence(PROFILE.toolchain.path, "scripts/pg-iterate.sh", "scripts/lake-locked.sh"),
      {
        selector: toolchain,
        version: "4.35.0",
        executables: ["lean", "lake"],
        declared_toolchain_hash: manifest.execution.toolchain_hash,
        declared_image_digest: manifest.execution.image_digest,
        binary_artifact_hashes: null,
        target_platform: null,
        runtime_library_closure: null,
        automatic_download_allowed: false,
      },
      "The source pins Lean 4.35.0. Exact Lean and Lake binaries, platform ABI, runtime libraries and their binding to the declared image remain unverified.",
    ),
    python_environment: requirement(
      evidence("scripts/requirements-validation.txt", "scripts/validate.sh", "scripts/pg-iterate.sh"),
      {
        interpreter_selector: "3.12",
        direct_exact_package_pins: pythonPins,
        required_commands: ["python3", "uv"],
        python_patch_version: null,
        python_binary_hash: null,
        uv_version: null,
        uv_binary_hash: null,
        resolved_transitive_lock: null,
        platform_wheel_hashes: null,
        preloaded_uv_cache_verified: false,
        requirements_file_is_transitive_lock: false,
        network_and_python_downloads_allowed: false,
      },
      "validate.sh requests Python 3.12 through uv and numpy==2.4.4. Interpreter and uv artifacts, resolved transitive wheels, platform compatibility and a complete offline uv cache remain unresolved.",
    ),
    native_runtime: requirement(
      evidence(...inventoryPaths, "lakefile.toml", "scripts/check-imports.sh"),
      {
        directly_observed_commands: ["bash", "env", "git", "lake", "lean", "python3", "uv", "awk", "cat", "cmp", "cp", "date", "dirname", "grep", "mkdir", "mktemp", "mv", "rm", "sed", "seq", "sleep", "stat", "tail", "tee", "xargs"],
        reviewed_vcvio_native_build: vcvioMetadata.lakefile,
        vcvio_compiler_command: "cc",
        native_compiler_linker_archiver_artifacts: null,
        transitive_executable_and_shared_library_inventory: null,
        real_vcvio_backends_required: true,
        empty_native_stub_archives_satisfy_requirement: false,
      },
      "The observed shell tools are a partial inventory. Native compilation, linking, archiving and transitive runtime libraries require an exact platform manifest. VCVio's empty-backend fallback does not establish working FFI dependencies.",
    ),
    mathlib_cache: requirement(
      evidence(PROFILE.lock.path, "scripts/lake-locked.sh", "scripts/pg-iterate.sh"),
      {
        mathlib_revision: mathlib.rev,
        guard_paths: [
          mathlib.package_path + "/.lake/build/lib/lean/Mathlib.olean",
          mathlib.package_path + "/.lake/build/lib/Mathlib.olean",
        ],
        missing_cache_behavior: "lake exe cache get",
        compiled_artifact_manifest: null,
        required_bindings: ["source tree", "all package revisions", "Lean and Lake binaries", "target platform", "module artifacts and build traces"],
        root_olean_presence_proves_cache_closure: false,
      },
      "The wrapper may fetch Mathlib's cache when its guard file is missing. Neither guard-file presence nor source pins verify the complete compiled cache and build traces needed offline.",
    ),
    compiled_inputs: requirement(
      evidence("scripts/pg-warm.sh", "scripts/pg-iterate.sh", "scripts/lake-locked.sh", "lakefile.toml", "scripts/ArkLibLintPlugin.lean", "scripts/StopTacticPlugin.lean"),
      {
        pg_warm_modules: warmModules,
        shared_plugin_targets: ["ArkLibLintPlugin:shared", "StopTacticPlugin:shared"],
        compiled_artifact_manifest: null,
        selected_file_import_closure: null,
        validation_runtime_artifacts: null,
      },
      "pg-iterate requires compiled imports. The nine pg-warm module closures, native plugins and validation executables still need exact compiled artifacts and matching build traces.",
    ),
    command_review: requirement(
      evidence(command.argv[0]),
      { ...command, independent_command_qualification: null },
      "The command matches this preparation version's supported source form. Source inventory and argument parsing do not authorize or qualify execution.",
    ),
    offline_execution: requirement(
      evidence("scripts/validate.sh", "scripts/lake-locked.sh", PROFILE.lock.path),
      {
        network_allowed: false,
        dependency_closure_manifest: null,
        missing_input_behavior: "fail closed without acquisition or downloads",
        observed_download_paths: ["Lake package materialization", "Git recursive submodule initialization", "uv interpreter and wheel resolution", "Mathlib cache get"],
        offline_completeness_proved: false,
      },
      "All dependency objects and caches must be present before an isolated job. The scripts retain possible download paths, and no offline execution or complete dependency closure is proved by this plan.",
    ),
    job_isolation: requirement(
      evidence("scripts/lake-locked.sh", "scripts/pg-warm.sh", "scripts/validate.sh"),
      {
        source_and_dependencies: "verified immutable inputs copied into a private writable job directory",
        private_writable_paths: ["job checkout", ".lake/build", ".lake/packages", ".lake/agent-build.lock", "HOME", "HOME/.cache/lake-build-slots", "uv cache", "TMPDIR"],
        shared_writable_inputs_allowed: false,
        host_credentials_allowed: false,
        required_enforcement: ["network isolation", "filesystem isolation", "process limits", "memory limits", "CPU and wall limits", "output bounds", "complete cleanup"],
        isolation_verified: false,
      },
      "The scripts write locks, build products, temporary files and caches. Per-job writable copies, a private HOME and private caches need runtime enforcement and independent verification.",
    ),
    runtime_qualification: requirement(
      evidence(PROFILE.toolchain.path, PROFILE.lock.path, ...inventoryPaths),
      { declared_execution: { ...manifest.execution, command: [...manifest.execution.command] }, evidence_verified: false },
      "The manifest's image, dependency, resource and qualification hashes are unverified bindings here. A qualified isolated runtime and original execution evidence are still required.",
    ),
    billing_evidence: requirement(
      evidence(...inventoryPaths),
      { dispatch_performed: false, original_usage_evidence: null, complete_original_provider_bill: null, billing_authority: null },
      "Dependency preparation creates no dispatch, usage evidence, provider bill or financial authority. Billing requires the existing bound original evidence and funding boundary.",
    ),
  };
  const body = {
    schema_version: "spawn.slop-cash.execution-preparation-plan.v1" as const,
    state: "source_prepared_blocked" as const,
    job_id: manifest.job_id,
    manifest_hash: manifest.manifest_hash,
    source: {
      repository: { ...manifest.source.receipt.repository },
      request_hash: manifest.source.request.request_hash,
      receipt_hash: manifest.source.receipt.receipt_hash,
      archive_sha256: manifest.source.receipt.archive.sha256,
      files_manifest_sha256: manifest.source.receipt.source.files_manifest_sha256,
    },
    command_inventory: PROFILE.command_inventory.map((entry) => ({
      ...entry,
      evidence: evidence(entry.path),
      execution_authorized: false as const,
    })),
    requirements,
    blockers: Object.entries(requirements).map(([requirement_id, entry]) => ({
      code: requirement_id + "_unresolved",
      requirement_id,
      reason: entry.reason,
    })),
    dependency_closure_verified: false as const,
    offline_complete: false as const,
    repository_commands_executed: false as const,
    execution_admitted: false as const,
    native_compute_authorization: null,
    billing_authority: null,
  };
  return freeze({ ...body, plan_hash: await runnerHash(body) });
}

export type ExecutionPreparationPlan = Awaited<
  ReturnType<typeof buildExecutionPreparationPlanFromVerified>
>;
