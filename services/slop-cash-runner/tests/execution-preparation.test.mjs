import test, { before } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import {
  acquisitionReceiptBody,
  canonicalRepositoryData as canonical,
  REPOSITORY_SOURCE_PROFILE as PROFILE,
} from "../src/contracts.ts";
import { verifyRepositoryArchive } from "../src/acquisition.ts";
import { verifyPreparedSource } from "../src/source-materializer.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import {
  buildExecutionPreparationPlan,
  buildExecutionPreparationPlanFromVerified,
} from "../src/execution-preparation.ts";
import { fixture } from "./supervisor-fixture.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
let source, manifest, verifiedSource, plan;

async function seal(value) {
  value.source.receipt.receipt_hash = await runnerHash(
    acquisitionReceiptBody(value.source.receipt),
  );
  value.manifest_hash = await runnerHash(runnerManifestBody(value));
  return value;
}

before(async () => {
  assert(
    process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH &&
      process.env.SLOP_CASH_SOURCE_TREE_PATH,
    "Pinned real-source prerequisites are required: SLOP_CASH_SOURCE_ARCHIVE_PATH and SLOP_CASH_SOURCE_TREE_PATH. No synthetic source substitutes.",
  );
  const archive = await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH);
  assert.equal(
    sha256(archive),
    "ce7b41f37ecb04e02b3f200ca96ef44541a87cb5259d3150ddec0090e6061057",
  );
  const facts = verifyRepositoryArchive({
    archive,
    tree: JSON.parse(await readFile(process.env.SLOP_CASH_SOURCE_TREE_PATH, "utf8")),
    transport: "controlled_exact_archive",
  });
  source = {
    archive,
    files_manifest: Buffer.from(canonical(facts.files)),
  };
  ({ manifest } = await fixture());
  const { files: _files, ...receiptFacts } = facts;
  manifest.source.receipt = {
    ...manifest.source.receipt,
    ...receiptFacts,
    source: { ...facts.source, retained: true },
  };
  manifest.execution.command = ["scripts/validate.sh"];
  await seal(manifest);
  verifiedSource = verifyPreparedSource(manifest, source);
  plan = await buildExecutionPreparationPlan({ manifest, source });
});

test("builds an immutable blocked plan from the full actual pinned source", () => {
  assert.equal(verifiedSource.files.length, 10717);
  assert.equal(plan.schema_version, "spawn.slop-cash.execution-preparation-plan.v1");
  assert.equal(plan.state, "source_prepared_blocked");
  assert.equal(plan.manifest_hash, manifest.manifest_hash);
  assert.equal(plan.source.receipt_hash, manifest.source.receipt.receipt_hash);
  assert.equal(plan.source.archive_sha256, sha256(source.archive));
  assert.equal(plan.source.files_manifest_sha256, sha256(source.files_manifest));
  assert.deepEqual(plan.source.repository, PROFILE.repository);
  assert.equal(plan.execution_admitted, false);
  assert.equal(plan.repository_commands_executed, false);
  assert.equal(plan.dependency_closure_verified, false);
  assert.equal(plan.offline_complete, false);
  assert.equal(plan.native_compute_authorization, null);
  assert.equal(plan.billing_authority, null);
  assert(Object.isFrozen(plan));
  assert(Object.isFrozen(plan.requirements.lake_packages.specification.packages));
  assert.throws(() => { plan.requirements.python_environment.status = "ready"; }, TypeError);
});

test("retains all twenty exact lock revisions and Lake's explicit quoted-name path rule", () => {
  const { packages, path_rule } = plan.requirements.lake_packages.specification;
  assert.deepEqual(packages.map(({ name, rev }) => [name, rev]), [
    ["CompPoly", "a1ac8925bde72472724e978d7aa9b94bef3149d9"],
    ["checkdecls", "3d425859e73fcfbef85b9638c2a91708ef4a22d4"],
    ["«doc-gen4»", "0e1ffe2e4ba5ecfdfaf15c65b8d3805dbb7134ae"],
    ["VCVio", "9054989327a7185ff19ef9ff0f119cccea479501"],
    ["mathlib", "56a005855ea17e0b0958f73ec801ae140b0a1679"],
    ["leansqlite", "4ed2f27ecf81792abc8ff848670ac4356d0c4794"],
    ["Cli", "c24fe6078c630e89b489bffe59b3e20ac30d12c8"],
    ["UnicodeBasic", "6e48acac3a91665fcdc4a20d50b7ce6b7b41711f"],
    ["BibtexQuery", "876b844aa52183cbcc0d82fdd4d1fc349f0dac34"],
    ["MD4Lean", "31907cc18f48a95384f99cee5582c00fb39e0f67"],
    ["QuantumFoundations", "901aaab7967ceecd2240d0b38bbde7cf3e2c14ac"],
    ["PolyFun", "4181c82238142d9b73403fbf4c4b13e1a801e400"],
    ["plausible", "dfa4f38190d07c37e315953e08b90fe2d95b3c24"],
    ["LeanSearchClient", "d6b4c7be5be75ec4917c873ac50c756dc1436372"],
    ["importGraph", "a41f0e9a4dea23188ea9cc1c41ac9f8bbafe0b93"],
    ["proofwidgets", "df72b022e558978a1c50264cfc4d7fec86fa8e04"],
    ["aesop", "4a174c490d8707121c4a9290800489f105d85e07"],
    ["Qq", "dce0ad79c486cb1fb504af04f953c3466b0c6db8"],
    ["batteries", "66e469188fe07963e5cf666c7d4433f45b8131c5"],
    ["cslib", "5b56df99362532c46e1175381fbbdd755bd56030"],
  ]);
  const lock = JSON.parse(Buffer.from(verifiedSource.readFile("lake-manifest.json")));
  for (let i = 0; i < packages.length; i++) {
    const { checkout_path, package_path, evidence, materialized_verified, ...pin } = packages[i];
    assert.deepEqual(pin, lock.packages[i]);
    assert.equal(materialized_verified, false);
    assert.equal(checkout_path, package_path);
    assert.equal(evidence[0].sha256, PROFILE.lock.sha256);
  }
  assert.equal(packages.find((entry) => entry.name === "«doc-gen4»").package_path, ".lake/packages/doc-gen4");
  assert.deepEqual(path_rule.quoted_name_mapping, { "«doc-gen4»": "doc-gen4" });
  assert(path_rule.upstream_sources.some((entry) => entry.git_blob_sha === "6446248a613a46212df4df633dcc5e7e12ed94ba"));
});

test("ties every requirement and compiled source input to verified source hashes", () => {
  const byPath = new Map(verifiedSource.files.map((file) => [file.path, file]));
  const identities = new Map();
  for (const entry of Object.values(plan.requirements)) {
    assert.equal(entry.status, "unresolved");
    assert(entry.evidence.length > 0);
    for (const file of entry.evidence) {
      assert.deepEqual(file, byPath.get(file.path));
      identities.set(file.path, file);
    }
  }
  for (const entry of plan.requirements.compiled_inputs.specification.pg_warm_modules) {
    assert.equal(entry.compiled_artifacts_verified, false);
    const modulePath = entry.name.replaceAll(".", "/") + ".lean";
    assert(entry.evidence.some((file) => file.path === modulePath));
    for (const file of entry.evidence) {
      assert.deepEqual(file, byPath.get(file.path));
      identities.set(file.path, file);
    }
  }
  for (const file of identities.values())
    assert.equal(sha256(verifiedSource.readFile(file.path)), file.sha256);
});

test("distinguishes Python's observed pins from unresolved interpreter, uv and wheel closure", () => {
  const python = plan.requirements.python_environment.specification;
  assert.equal(python.interpreter_selector, "3.12");
  assert.deepEqual(python.direct_exact_package_pins, [{ name: "numpy", version: "2.4.4" }]);
  assert.deepEqual(python.required_commands, ["python3", "uv"]);
  for (const field of ["python_patch_version", "python_binary_hash", "uv_version", "uv_binary_hash", "resolved_transitive_lock", "platform_wheel_hashes"])
    assert.equal(python[field], null);
  assert.equal(python.preloaded_uv_cache_verified, false);
  assert.equal(python.requirements_file_is_transitive_lock, false);
  assert.equal(python.network_and_python_downloads_allowed, false);
});

test("records the approved root gitlink and known VCVio children without claiming recursive completion", () => {
  const root = plan.requirements.root_gitlink.specification;
  assert.equal(root.path, "external/zk-payments-confetti");
  assert.equal(root.commit, "0d13b4211cd6aa76111b8d7b5c9aeb9097cb6e7b");
  assert.equal(root.url, "https://github.com/dmarzzz/zk-payments-confetti.git");
  assert.equal(root.recursively_materialized_verified, false);
  const nested = plan.requirements.recursive_gitlinks.specification;
  assert.equal(nested.inventory_roots.length, 21);
  assert.equal(nested.recursive_inventory_complete, false);
  assert.equal(nested.recursive_contents_verified, false);
  assert.deepEqual(nested.known_vcvio_gitlinks.map(({ path, revision }) => [path, revision]), [
    ["third_party/c-fn-dsa", "33026d4d2734049a23f065f77eea11c35de58d76"],
    ["third_party/mldsa-native", "db65535319d9750d75d34c6d170677415f9d2c46"],
    ["third_party/mlkem-native", "d2cae2be522a67bfae26100fdb520576f1b2ef90"],
  ]);
  assert(nested.known_vcvio_gitlinks.every((entry) => entry.materialized_verified === false));
  const git = plan.requirements.git_metadata.specification;
  assert.equal(git.root_commit, PROFILE.repository.commit);
  assert.equal(git.root_tree, PROFILE.repository.tree);
  assert.equal(git.metadata_prepared_verified, false);
  assert.equal(git.fabricated_commit_or_head_allowed, false);
  assert(git.required_operations.includes("git rev-parse --show-toplevel"));
  assert(git.required_operations.includes("git ls-files -z"));
  assert(plan.requirements.git_metadata.evidence.some((file) => file.path === "scripts/check-layout.py"));
  assert(git.required_operations.includes("git submodule update --init --recursive --quiet"));
});

test("includes native binary closure, Mathlib cache and all nine pg-warm compiled inputs", () => {
  const lean = plan.requirements.lean_toolchain.specification;
  assert.equal(lean.selector, "leanprover/lean4:v4.35.0");
  assert.equal(lean.binary_artifact_hashes, null);
  assert.equal(lean.target_platform, null);
  assert.equal(lean.runtime_library_closure, null);
  const native = plan.requirements.native_runtime.specification;
  assert(native.directly_observed_commands.includes("bash"));
  assert(native.directly_observed_commands.includes("git"));
  assert(native.directly_observed_commands.includes("cp"));
  assert(native.directly_observed_commands.includes("cmp"));
  assert(plan.requirements.native_runtime.evidence.some((file) => file.path === "scripts/check-imports.sh"));
  assert.equal(native.vcvio_compiler_command, "cc");
  assert.equal(native.native_compiler_linker_archiver_artifacts, null);
  assert.equal(native.transitive_executable_and_shared_library_inventory, null);
  assert.equal(native.real_vcvio_backends_required, true);
  assert.equal(native.empty_native_stub_archives_satisfy_requirement, false);
  const mathlib = plan.requirements.mathlib_cache.specification;
  assert.equal(mathlib.mathlib_revision, "56a005855ea17e0b0958f73ec801ae140b0a1679");
  assert.deepEqual(mathlib.guard_paths, [
    ".lake/packages/mathlib/.lake/build/lib/lean/Mathlib.olean",
    ".lake/packages/mathlib/.lake/build/lib/Mathlib.olean",
  ]);
  assert.equal(mathlib.root_olean_presence_proves_cache_closure, false);
  assert.equal(mathlib.compiled_artifact_manifest, null);
  const compiled = plan.requirements.compiled_inputs.specification;
  assert.deepEqual(compiled.pg_warm_modules.map((entry) => entry.name), [
    "ArkLib.Data.CodingTheory.ProximityGap.MCAThresholdLedger",
    "ArkLib.Data.CodingTheory.ProximityGap.KKH26WitnessSpread",
    "ArkLib.Data.CodingTheory.ProximityGap.KKH26ThornerZaman",
    "ArkLib.Data.CodingTheory.ProximityGap.KKH26PolyFieldCeiling",
    "ArkLib.Data.CodingTheory.ProximityGap.MCAWitnessSpread",
    "ArkLib.Data.CodingTheory.ProximityGap.JohnsonListBound",
    "ArkLib.Data.CodingTheory.ProximityGap.InterleavingStabilityMCA",
    "ArkLib.Data.CodingTheory.ProximityGap.InterleavingStabilityMCAP",
    "ArkLib.Data.CodingTheory.Connections.ListDecodingAndCA",
  ]);
  assert.deepEqual(compiled.shared_plugin_targets, ["ArkLibLintPlugin:shared", "StopTacticPlugin:shared"]);
  assert.equal(compiled.compiled_artifact_manifest, null);
});

test("keeps command review, private caches, isolation, qualification and billing blocked", () => {
  assert.deepEqual(plan.blockers.map((entry) => entry.requirement_id), [
    "lake_packages", "root_gitlink", "recursive_gitlinks", "git_metadata",
    "lean_toolchain", "python_environment", "native_runtime", "mathlib_cache",
    "compiled_inputs", "command_review", "offline_execution", "job_isolation",
    "runtime_qualification", "billing_evidence",
  ]);
  assert(plan.command_inventory.every((entry) => entry.execution_authorized === false));
  assert.deepEqual(plan.command_inventory.map(({ path, sha256 }) => ({ path, sha256 })), PROFILE.command_inventory);
  assert.equal(plan.requirements.command_review.specification.execution_authorized, false);
  assert.equal(plan.requirements.offline_execution.specification.offline_completeness_proved, false);
  assert.equal(plan.requirements.offline_execution.specification.network_allowed, false);
  const isolation = plan.requirements.job_isolation.specification;
  assert(isolation.private_writable_paths.includes("HOME"));
  assert(isolation.private_writable_paths.includes("HOME/.cache/lake-build-slots"));
  assert(isolation.private_writable_paths.includes("uv cache"));
  assert.equal(isolation.shared_writable_inputs_allowed, false);
  assert.equal(isolation.isolation_verified, false);
  assert.equal(plan.requirements.runtime_qualification.specification.evidence_verified, false);
  assert.equal(plan.requirements.billing_evidence.specification.dispatch_performed, false);
  assert.equal(plan.requirements.billing_evidence.specification.original_usage_evidence, null);
  assert.equal(plan.requirements.billing_evidence.specification.complete_original_provider_bill, null);
  assert.equal(plan.requirements.billing_evidence.specification.billing_authority, null);
});

test("hashes the canonical body deterministically and reuses the genuine verified source", async () => {
  const again = await buildExecutionPreparationPlanFromVerified({
    manifest: structuredClone(manifest),
    verifiedSource,
  });
  assert.deepEqual(again, plan);
  const { plan_hash, ...body } = plan;
  assert.equal(plan_hash, await runnerHash(body));
  const reordered = Object.fromEntries(Object.entries(body).reverse());
  assert.equal(plan_hash, await runnerHash(reordered));
  const changed = structuredClone(manifest);
  changed.scope.work_revision++;
  await seal(changed);
  const changedPlan = await buildExecutionPreparationPlan({ manifest: changed, source });
  assert.notEqual(changedPlan.manifest_hash, plan.manifest_hash);
  assert.notEqual(changedPlan.plan_hash, plan.plan_hash);
});

test("rejects fabricated or rebound verified source views", async () => {
  await assert.rejects(
    buildExecutionPreparationPlanFromVerified({ manifest, verifiedSource: { ...verifiedSource } }),
    { code: "SLOP_CASH_SOURCE_UNVERIFIED" },
  );
  const rebound = structuredClone(manifest);
  rebound.job_id = "another-job";
  await seal(rebound);
  await assert.rejects(
    buildExecutionPreparationPlanFromVerified({ manifest: rebound, verifiedSource }),
    { code: "SLOP_CASH_SOURCE_MANIFEST_HASH" },
  );
});

test("rejects corrupt archive bytes and unbound runner manifests", async () => {
  const archive = Buffer.from(source.archive);
  archive[archive.length - 1] ^= 1;
  await assert.rejects(
    buildExecutionPreparationPlan({ manifest, source: { ...source, archive } }),
    { code: "SLOP_CASH_SOURCE_ARCHIVE_HASH" },
  );
  const rebound = structuredClone(manifest);
  rebound.scope.work_revision++;
  await assert.rejects(
    buildExecutionPreparationPlan({ manifest: rebound, source }),
    { code: "SLOP_CASH_SOURCE_MANIFEST_HASH" },
  );
});

test("rejects changed lock, script and Python requirements hashes even after receipt resealing", async () => {
  for (const path of ["lake-manifest.json", "scripts/validate.sh", "scripts/requirements-validation.txt"]) {
    const files = JSON.parse(Buffer.from(source.files_manifest));
    files.find((entry) => entry.path === path).sha256 = "f".repeat(64);
    const files_manifest = Buffer.from(canonical(files));
    const changed = structuredClone(manifest);
    changed.source.receipt.source.files_manifest_sha256 = sha256(files_manifest);
    await seal(changed);
    await assert.rejects(
      buildExecutionPreparationPlan({ manifest: changed, source: { ...source, files_manifest } }),
      { code: "SLOP_CASH_SOURCE_INVENTORY_MISMATCH" },
      path,
    );
  }
});

test("rejects unknown commands and flags rather than treating source inventory as permission", async () => {
  for (const command of [
    ["/opt/runner/validate"],
    ["scripts/validate.sh", "--unknown"],
    ["scripts/validate.sh", "--docs"],
    ["scripts/validate.sh", "--axioms", "--docs"],
    ["scripts/pg-warm.sh", "--help"],
    ["scripts/lake-locked.sh", "update"],
    ["scripts/pg-iterate.sh", "../../outside.lean"],
  ]) {
    const changed = structuredClone(manifest);
    changed.execution.command = command;
    await seal(changed);
    await assert.rejects(
      buildExecutionPreparationPlan({ manifest: changed, source }),
      { code: "SLOP_CASH_PREPARATION_COMMAND_UNSUPPORTED" },
      command.join(" "),
    );
  }
});

test("records supported axiom, warm, iteration and Lake commands as blocked requests", async () => {
  for (const command of [
    ["scripts/validate.sh", "--axioms"],
    ["scripts/pg-warm.sh"],
    ["scripts/pg-iterate.sh", "-q", "ArkLib/Data/CodingTheory/ProximityGap/MCAThresholdLedger.lean"],
    ["scripts/lake-locked.sh", "build"],
  ]) {
    const changed = structuredClone(manifest);
    changed.execution.command = command;
    await seal(changed);
    const result = await buildExecutionPreparationPlan({ manifest: changed, source });
    assert.deepEqual(result.requirements.command_review.specification.argv, command);
    assert.equal(result.requirements.command_review.specification.working_directory, "job_checkout_root");
    assert.equal(result.execution_admitted, false);
    assert.equal(result.billing_authority, null);
    assert.equal(result.blockers.length, plan.blockers.length);
    assert.notEqual(result.plan_hash, plan.plan_hash);
  }
});
