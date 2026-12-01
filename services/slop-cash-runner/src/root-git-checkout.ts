import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { gitIndex } from "./git-checkout-files.ts";
import { addLeaf, directoryAt, emptyDirectory, installGit, physicalEntryCount, readCheckout,
  writeCheckout, type RepositoryReadback } from "./git-checkout-layout.ts";
import { deriveDependencyGraph, DEPENDENCY_CHECKOUT_LIMITS, holdDependencyObjects,
  type DependencyEdge, type DependencyLimits } from "./dependency-source-graph.ts";
import { gitId, objectHeader, sha256, type GitObjectIdentity as ObjectIdentity, type PreparedGitObject as GitObject } from "./git-object.ts";
import {
  HISTORICAL_GIT_PIN as historicalPin, holdHistoricalGitInput, verifyHistoricalGitInput,
  type HistoricalGitInputLimits, type HistoricalGitSnapshot,
} from "./historical-git-input.ts";
import { canonicalRepositoryData as canonical, REPOSITORY_SOURCE_PROFILE as PROFILE } from "./contracts.ts";
import { closed, runnerAssert as assert, type RunnerJobManifest } from "./runner-contracts.ts";
import {
  assertVerifiedPreparedSource,
  preparedSourceGitTrees,
  type VerifiedPreparedSource,
} from "./source-materializer.ts";
import {
  createPreparedSourceStage,
  openPreparedCheckout,
  sameInode,
  type PreparationGuard,
} from "./source-stage.ts";

const limits = PROFILE.acquisition_limits;
export const ROOT_GIT_CHECKOUT_LIMITS = Object.freeze({
  commit_bytes: 64 * 1024,
  members: limits.members,
  path_depth: 64,
  worktree_bytes: limits.expanded_bytes,
  object_count: limits.members + 2,
  object_bytes: limits.file_bytes,
  raw_object_bytes: limits.expanded_bytes + limits.metadata_bytes + 64 * 1024,
  index_bytes: limits.metadata_bytes,
  elapsed_ms: 180_000,
});
type CheckoutLimits = { -readonly [K in keyof typeof ROOT_GIT_CHECKOUT_LIMITS]: number };

interface RootGitSourceInput {
  readonly manifest: RunnerJobManifest;
  readonly verifiedSource: VerifiedPreparedSource;
  readonly rootCommitBytes: Uint8Array;
  readonly signal: AbortSignal;
  readonly limits?: Partial<CheckoutLimits>;
}

const originalCommitBodySha256 = "cf3c91a80420977d8fe10ea48d5e62380bcc70903ab22e833f7cbc9220f4ae17";

interface RootGitPlan {
  readonly source: VerifiedPreparedSource;
  readonly looseObjects: ReadonlyMap<string, ReadonlyMap<string, GitObject>>;
  readonly metadata: ReadonlyMap<string, Buffer>;
  readonly policySha256: string;
  readonly historical?: HistoricalGitSnapshot;
}
export interface RootGitCheckoutReceipt {
  readonly schema_version: "spawn.slop-cash.root-git-checkout.v1";
  readonly scope: "root_only";
  readonly directory: string;
  readonly manifest_hash: string;
  readonly source_receipt_hash: string;
  readonly source_inventory_sha256: string;
  readonly root_commit: string;
  readonly root_tree: string;
  readonly shallow_boundary: string;
  readonly index_sha256: string;
  readonly object_count: number;
  readonly object_inventory_sha256: string;
  readonly historical_snapshot: Readonly<{
    readonly state: "historical_snapshot_missing";
    readonly required_commit: string;
    readonly required_tree: string;
    readonly policy_path: string;
    readonly policy_sha256: string;
  }>;
  readonly unmaterialized_gitlinks: VerifiedPreparedSource["unmaterialized_gitlinks"];
  readonly unresolved_lake_checkout_count: 20;
  readonly unresolved_gitlink_checkout_count: 4;
  readonly compiler_artifacts: "not_prepared";
  readonly offline_qualification: "required";
  readonly execution_admitted: false;
}


function loweredLimits<T extends Record<string, number>>(maximum: T, input: Partial<T> | undefined, error: string): T {
  const values = { ...maximum };
  if (input === undefined) return values;
  assert(input !== null && typeof input === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(input)), error);
  for (const key of Reflect.ownKeys(input)) {
    assert(typeof key === "string" && Object.hasOwn(values, key), error);
    const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
    assert("value" in descriptor && Number.isSafeInteger(descriptor.value) &&
      descriptor.value >= 0 && descriptor.value <= maximum[key], error);
    values[key as keyof T] = descriptor.value;
  }
  return values;
}
function checkoutLimits(input: Partial<CheckoutLimits> | undefined): CheckoutLimits {
  return loweredLimits(ROOT_GIT_CHECKOUT_LIMITS as CheckoutLimits, input, "SLOP_CASH_ROOT_GIT_LIMIT_INVALID");
}

function planRootGit(input: RootGitSourceInput, bounds: CheckoutLimits, signal: PreparationGuard): RootGitPlan {
  signal.throwIfAborted();
  const source = input.verifiedSource;
  assertVerifiedPreparedSource(input.manifest, source);
  assert(source.files.length + source.directories.length <= bounds.members &&
    source.source.source_bytes <= bounds.worktree_bytes &&
    [...source.files.map((file) => file.path), ...source.directories]
      .every((path) => path.split("/").length <= bounds.path_depth),
  "SLOP_CASH_ROOT_GIT_WORKTREE_LIMIT");
  assert(input.rootCommitBytes instanceof Uint8Array && input.rootCommitBytes.byteLength > 0 &&
    input.rootCommitBytes.byteLength <= bounds.commit_bytes, "SLOP_CASH_ROOT_GIT_COMMIT_LIMIT");

  const commitBytes = Buffer.from(input.rootCommitBytes);
  const { commit, tree } = PROFILE.repository;
  assert(gitId("commit", commitBytes) === commit && sha256(commitBytes) === originalCommitBodySha256 &&
    commitBytes.subarray(0, 46).equals(Buffer.from("tree " + tree + "\n")),
  "SLOP_CASH_ROOT_GIT_COMMIT_ID");
  const policyBytes = source.readFile(historicalPin.policy_path);
  const policy = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(policyBytes));
  assert(policy.revision === historicalPin.commit && policy.repository === historicalPin.repository,
    "SLOP_CASH_ROOT_GIT_HISTORICAL_PIN");

  const looseObjects = new Map<string, Map<string, GitObject>>();
  let count = 0, rawBytes = 0;
  const add = (entry: GitObject) => {
    signal.throwIfAborted();
    const { oid, type, bytes, sha256: hash } = entry.identity;
    const prefix = oid.slice(0, 2), suffix = oid.slice(2);
    if (!looseObjects.has(prefix)) looseObjects.set(prefix, new Map());
    const group = looseObjects.get(prefix)!;
    const prior = group.get(suffix);
    if (prior) {
      assert(prior.identity.type === type && prior.identity.bytes === bytes && prior.identity.sha256 === hash,
        "SLOP_CASH_ROOT_GIT_OBJECT_CONFLICT");
      return;
    }
    count++;
    rawBytes += objectHeader(type, bytes).length + bytes;
    assert(count <= bounds.object_count && bytes <= bounds.object_bytes &&
      rawBytes <= bounds.raw_object_bytes, "SLOP_CASH_ROOT_GIT_OBJECT_LIMIT");
    group.set(suffix, entry);
  };
  add({ identity: { oid: commit, type: "commit", bytes: commitBytes.length, sha256: originalCommitBodySha256 },
    body: { bytes: commitBytes } });
  for (const [oid, body] of preparedSourceGitTrees(source)) {
    add({ identity: { oid, type: "tree", bytes: body.length, sha256: sha256(body) }, body: { bytes: body } });
  }
  for (const file of source.files) {
    add({
      identity: { oid: file.git_blob_sha, type: "blob", bytes: file.bytes, sha256: file.sha256 },
      body: { sourcePath: file.path },
    });
  }
  return {
    source,
    looseObjects,
    metadata: new Map([
      ["HEAD", Buffer.from(commit + "\n")],
      ["shallow", Buffer.from(commit + "\n")],
      ["config", Buffer.from("[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tsymlinks = true\n")],
      ["index", gitIndex([
        ...source.files.map((file) => ({ path: file.path, mode: file.mode, oid: file.git_blob_sha })),
        ...source.unmaterialized_gitlinks.map((link) => ({ path: link.path, mode: "160000", oid: link.commit })),
      ], bounds.index_bytes)],
    ]),
    policySha256: sha256(policyBytes),
  };
}

function rootLayout(plan: RootGitPlan) {
  const layout = emptyDirectory();
  for (const path of plan.source.directories) directoryAt(layout, path);
  for (const file of plan.source.files) addLeaf(layout, file.path, {kind: "tracked", file, body: {sourcePath: file.path}});
  const objects = [...plan.looseObjects.values()].flatMap((group) => [...group.values()]);
  installGit(layout, plan.metadata, objects, plan.historical ? historicalPin : undefined);
  return layout;
}

function checkoutReceipt(
  directory: string, plan: RootGitPlan, readback: RepositoryReadback,
): RootGitCheckoutReceipt {
  return Object.freeze({
    schema_version: "spawn.slop-cash.root-git-checkout.v1",
    scope: "root_only",
    directory,
    manifest_hash: plan.source.manifest_hash,
    source_receipt_hash: plan.source.receipt_hash,
    source_inventory_sha256: plan.source.source.files_manifest_sha256,
    root_commit: PROFILE.repository.commit,
    root_tree: PROFILE.repository.tree,
    shallow_boundary: PROFILE.repository.commit,
    index_sha256: readback.index_sha256,
    object_count: readback.inventory.length,
    object_inventory_sha256: sha256(canonical(readback.inventory)),
    historical_snapshot: Object.freeze({
      state: "historical_snapshot_missing",
      required_commit: historicalPin.commit,
      required_tree: historicalPin.tree,
      policy_path: historicalPin.policy_path,
      policy_sha256: plan.policySha256,
    }),
    unmaterialized_gitlinks: plan.source.unmaterialized_gitlinks,
    unresolved_lake_checkout_count: PROFILE.lock.package_count,
    unresolved_gitlink_checkout_count: 4,
    compiler_artifacts: "not_prepared",
    offline_qualification: "required",
    execution_admitted: false,
  });
}

function checkoutGuard(input: AbortSignal, elapsedMs: number): PreparationGuard {
  const deadline = performance.now() + elapsedMs;
  const signal = AbortSignal.any([input, AbortSignal.timeout(elapsedMs)]);
  return {
    throwIfAborted() {
      signal.throwIfAborted();
      assert(performance.now() < deadline, "SLOP_CASH_ROOT_GIT_ELAPSED_LIMIT");
    },
  };
}

const sourceInputKeys = ["manifest", "verifiedSource", "rootCommitBytes", "signal"];

async function materializePlan(plan: RootGitPlan, destination: string, signal: PreparationGuard) {
  await setImmediate();
  signal.throwIfAborted();
  const stage = await createPreparedSourceStage(destination, ".slop-root-git-", signal);
  let published = false;
  try {
    const layout = rootLayout(plan);
    await writeCheckout(stage.root, layout, {source: plan.source}, signal);
    const readback = (await readCheckout(stage.root.handle, layout, signal)).results.get("")!;
    signal.throwIfAborted();
    const directory = await stage.publish();
    published = true;
    return { directory, readback };
  } finally {
    await stage.close(published);
  }
}

export async function materializeRootGitCheckout(
  input: RootGitSourceInput & { readonly destinationParent: string },
): Promise<RootGitCheckoutReceipt> {
  closed(input, [...sourceInputKeys, "destinationParent", ...(Object.hasOwn(input, "limits") ? ["limits"] : [])]);
  const bounds = checkoutLimits(input.limits);
  const signal = checkoutGuard(input.signal, bounds.elapsed_ms);
  const plan = planRootGit(input, bounds, signal);
  const { directory, readback } = await materializePlan(plan, input.destinationParent, signal);
  return checkoutReceipt(directory, plan, readback);
}

async function verifyPlan(plan: RootGitPlan, directory: string, signal: PreparationGuard) {
  await setImmediate();
  signal.throwIfAborted();
  const checkout = await openPreparedCheckout(directory);
  try {
    const readback = (await readCheckout(checkout.handle, rootLayout(plan), signal)).results.get("")!;
    const current = await openPreparedCheckout(checkout.path);
    try {
      assert(sameInode(checkout.stat, current.stat), "SLOP_CASH_ROOT_GIT_LAYOUT");
    } finally {
      await current.handle.close();
    }
    signal.throwIfAborted();
    return readback;
  } finally {
    await checkout.handle.close();
  }
}

export async function verifyRootGitCheckout(
  input: RootGitSourceInput & { readonly checkoutRoot: string },
): Promise<RootGitCheckoutReceipt> {
  closed(input, [...sourceInputKeys, "checkoutRoot", ...(Object.hasOwn(input, "limits") ? ["limits"] : [])]);
  const bounds = checkoutLimits(input.limits);
  const signal = checkoutGuard(input.signal, bounds.elapsed_ms);
  const plan = planRootGit(input, bounds, signal);
  const readback = await verifyPlan(plan, input.checkoutRoot, signal);
  return checkoutReceipt(input.checkoutRoot, plan, readback);
}

interface HistoricalGitSourceInput extends RootGitSourceInput {
  readonly historicalInputDirectory: string;
  readonly historicalLimits?: Partial<HistoricalGitInputLimits>;
}
export interface HistoricalGitCheckoutReceipt extends Omit<RootGitCheckoutReceipt,
  "schema_version" | "scope" | "shallow_boundary" | "historical_snapshot"> {
  readonly schema_version: "spawn.slop-cash.historical-git-checkout.v1";
  readonly scope: "root_with_historical_snapshot";
  readonly shallow_boundaries: readonly string[];
  readonly historical_snapshot: Readonly<{
    state: "complete";
    repository: string;
    commit: string;
    tree: string;
    original_parent_commits: readonly string[];
    ancestry_included: false;
    ref: string;
    policy_path: string;
    policy_sha256: string;
    input_manifest_sha256: string;
    object_count: number;
    object_inventory_sha256: string;
  }>;
}

async function planHistoricalGit(input: HistoricalGitSourceInput, bounds: CheckoutLimits, signal: PreparationGuard) {
  const root = planRootGit(input, bounds, signal);
  const historical = await verifyHistoricalGitInput(root.source, input.historicalInputDirectory, signal, input.historicalLimits);
  return mergeHistorical(root, historical, bounds, signal);
}

function mergeHistorical(root: RootGitPlan, historical: HistoricalGitSnapshot, bounds: CheckoutLimits, signal: PreparationGuard) {
  const objects = new Map<string, GitObject>();
  for (const group of root.looseObjects.values()) for (const object of group.values()) objects.set(object.identity.oid, object);
  for (const [oid, object] of historical.objects) {
    signal.throwIfAborted();
    const prior = objects.get(oid);
    assert(!prior || canonical(prior.identity) === canonical(object.identity), "SLOP_CASH_ROOT_GIT_OBJECT_CONFLICT");
    if (!prior) objects.set(oid, object);
  }
  const looseObjects = new Map<string, Map<string, GitObject>>();
  let rawBytes = 0;
  for (const [oid, object] of objects) {
    signal.throwIfAborted();
    rawBytes += objectHeader(object.identity.type, object.identity.bytes).length + object.identity.bytes;
    assert(objects.size <= bounds.object_count && object.identity.bytes <= bounds.object_bytes &&
      rawBytes <= bounds.raw_object_bytes, "SLOP_CASH_ROOT_GIT_OBJECT_LIMIT");
    const prefix = oid.slice(0, 2);
    if (!looseObjects.has(prefix)) looseObjects.set(prefix, new Map());
    looseObjects.get(prefix)!.set(oid.slice(2), object);
  }
  const metadata = new Map(root.metadata);
  metadata.set("shallow", Buffer.from([PROFILE.repository.commit, historicalPin.commit].sort().join("\n") + "\n"));
  return { ...root, looseObjects, metadata, historical };
}

function historicalReceipt(
  directory: string, plan: RootGitPlan & { historical: HistoricalGitSnapshot },
  readback: RepositoryReadback,
): HistoricalGitCheckoutReceipt {
  const { schema_version, scope, shallow_boundary, historical_snapshot, ...root } = checkoutReceipt(directory, plan, readback);
  const objects = readback.inventory.filter((entry) => plan.historical.objects.has(entry.oid));
  assert(objects.length === plan.historical.objects.size, "SLOP_CASH_HISTORY_CLOSURE");
  return Object.freeze({
    ...root,
    schema_version: "spawn.slop-cash.historical-git-checkout.v1",
    scope: "root_with_historical_snapshot",
    shallow_boundaries: Object.freeze([PROFILE.repository.commit, historicalPin.commit].sort()),
    historical_snapshot: Object.freeze({
      state: "complete",
      repository: historicalPin.repository,
      commit: historicalPin.commit,
      tree: historicalPin.tree,
      original_parent_commits: plan.historical.parents,
      ancestry_included: false,
      ref: historicalPin.ref,
      policy_path: historicalPin.policy_path,
      policy_sha256: plan.policySha256,
      input_manifest_sha256: plan.historical.inputManifestSha256,
      object_count: objects.length,
      object_inventory_sha256: sha256(canonical(objects)),
    }),
  });
}

function historicalInput(input: HistoricalGitSourceInput, destinationKey: string) {
  closed(input, [...sourceInputKeys, destinationKey, "historicalInputDirectory",
    ...(Object.hasOwn(input, "limits") ? ["limits"] : []),
    ...(Object.hasOwn(input, "historicalLimits") ? ["historicalLimits"] : [])]);
  const bounds = checkoutLimits(input.limits);
  return { bounds, signal: checkoutGuard(input.signal, bounds.elapsed_ms) };
}

export async function materializeHistoricalGitCheckout(
  input: HistoricalGitSourceInput & { readonly destinationParent: string },
): Promise<HistoricalGitCheckoutReceipt> {
  const { bounds, signal } = historicalInput(input, "destinationParent");
  const plan = await planHistoricalGit(input, bounds, signal);
  const { directory, readback } = await materializePlan(plan, input.destinationParent, signal);
  return historicalReceipt(directory, plan, readback);
}

export async function verifyHistoricalGitCheckout(
  input: HistoricalGitSourceInput & { readonly checkoutRoot: string },
): Promise<HistoricalGitCheckoutReceipt> {
  const { bounds, signal } = historicalInput(input, "checkoutRoot");
  const plan = await planHistoricalGit(input, bounds, signal);
  const readback = await verifyPlan(plan, input.checkoutRoot, signal);
  return historicalReceipt(input.checkoutRoot, plan, readback);
}

export { DEPENDENCY_CHECKOUT_LIMITS };
interface DependencyGitSourceInput extends HistoricalGitSourceInput {
  readonly dependencyObjectsDirectory: string;
  readonly dependencyLimits?: Partial<DependencyLimits>;
}
function repositoryConfig(core: Buffer, origin: string, modules: readonly DependencyEdge[]) {
  const stanzas = modules.map((edge) => '[submodule "' + edge.name + '"]\n\turl = ' + edge.origin + '\n\tactive = true\n');
  return Buffer.from(core.toString("utf8") + '[remote "origin"]\n\turl = ' + origin + "\n" + stanzas.join(""));
}
function compositeLayout(plan: RootGitPlan, graph: Awaited<ReturnType<typeof deriveDependencyGraph>>) {
  const metadata = new Map(plan.metadata);
  const core = metadata.get("config")!;
  const origin = "https://github.com/" + PROFILE.repository.repository;
  metadata.set("config", repositoryConfig(core, origin, graph.rootModules));
  const layout = rootLayout({...plan, metadata});
  for (const node of graph.nodes) {
    const repo = directoryAt(layout, node.edge.checkout_path);
    assert(!repo.repository && !repo.files.size && !repo.directories.size, "SLOP_CASH_DEPENDENCY_MOUNT");
    repo.repository = node.edge.checkout_path;
    for (const entry of node.entries.values()) if (entry.mode === "40000" || entry.mode === "160000") directoryAt(repo, entry.path);
    for (const file of node.files) addLeaf(repo, file.path, {kind: "tracked", file, body: {raw: node.objects.get(file.git_blob_sha)!}});
    const head = Buffer.from(node.edge.commit + "\n");
    installGit(repo, new Map([["HEAD", head], ["shallow", head], ["index", node.index],
      ["config", repositoryConfig(core, node.edge.origin, node.modules)]]),
    [...node.objects.values()].map((identity) => ({identity, body: {raw: identity}})));
  }
  return layout;
}
function dependencyReceipt(plan: RootGitPlan & {historical: HistoricalGitSnapshot}, graph: Awaited<ReturnType<typeof deriveDependencyGraph>>,
  readback: ReadonlyMap<string, RepositoryReadback>) {
  const root = readback.get("")!;
  const history = historicalReceipt("", plan, root);
  const sourceConfig = (files: readonly {path: string; git_blob_sha: string; sha256: string}[]) =>
    files.map(({path, git_blob_sha, sha256}) => ({path, git_blob_sha, sha256}));
  const repositories = graph.nodes.map((node) => {
    const actual = readback.get(node.edge.checkout_path)!;
    return {
      ...node.edge, tree: node.tree, original_parent_commits: node.original_parents, shallow_boundary: node.edge.commit,
      config_sha256: actual.config_sha256, index_sha256: actual.index_sha256, worktree_sha256: sha256(canonical(actual.files)),
      tracked_blob_count: actual.files.length, object_count: actual.inventory.length, object_inventory_sha256: sha256(canonical(actual.inventory)),
      source_configuration: sourceConfig(actual.files.filter((f) => node.source_configuration.some((c) => c.path === f.path))),
    };
  }).sort((a,b) => Buffer.compare(Buffer.from(a.checkout_path), Buffer.from(b.checkout_path)));
  const header = rootCommitHeaders(plan);
  const evidence = {
    manifest_hash: history.manifest_hash, source_receipt_hash: history.source_receipt_hash,
    source_inventory_sha256: history.source_inventory_sha256, archive_sha256: plan.source.archive.sha256,
    root_commit: history.root_commit, root_tree: history.root_tree, root_origin: "https://github.com/" + PROFILE.repository.repository,
    root_original_parent_commits: header, root_config_sha256: root.config_sha256, root_index_sha256: root.index_sha256,
    root_worktree_sha256: sha256(canonical(root.files)), root_object_count: root.inventory.length,
    root_object_inventory_sha256: history.object_inventory_sha256, shallow_boundaries: history.shallow_boundaries,
    historical_snapshot: history.historical_snapshot,
    root_source_configuration: sourceConfig(root.files.filter((f) => [".gitmodules", PROFILE.lock.path, "lakefile.toml"].includes(f.path))),
    dependency_object_inventory_sha256: graph.inventory, lake_checkout_count: graph.lakeEdges, gitlink_checkout_count: graph.gitlinks, repositories,
  };
  return {
    schema_version: "spawn.slop-cash.dependency-git-checkout.v1" as const, scope: "root_with_history_and_dependency_checkouts" as const,
    ...evidence, graph_sha256: sha256(canonical(evidence)), compiler_artifacts: "not_prepared" as const,
    offline_execution: "unresolved" as const, offline_qualification: "required" as const, execution_admitted: false as const,
    original_provider_bill: "unresolved" as const, settlement_eligible: false as const, billing_authority: null,
  };
}
function rootCommitHeaders(plan: RootGitPlan) {
  const oid = PROFILE.repository.commit;
  const body = plan.looseObjects.get(oid.slice(0,2))!.get(oid.slice(2))!.body;
  assert("bytes" in body, "SLOP_CASH_ROOT_GIT_COMMIT_ID");
  return body.bytes.toString("utf8").split("\n\n", 1)[0].split("\n").filter((line) => line.startsWith("parent ")).map((line) => line.slice(7));
}
async function dependencyCheckout(input: DependencyGitSourceInput, key: "destinationParent" | "checkoutRoot") {
  const fields = closed(input, [...sourceInputKeys, key, "historicalInputDirectory", "dependencyObjectsDirectory",
    ...["limits", "historicalLimits", "dependencyLimits"].filter((name) => Object.hasOwn(input, name))]);
  const location = fields[key];
  assert(typeof location === "string", "SLOP_CASH_SOURCE_DESTINATION_INVALID");
  const bounds = loweredLimits(DEPENDENCY_CHECKOUT_LIMITS as DependencyLimits, input.dependencyLimits, "SLOP_CASH_DEPENDENCY_LIMIT_INVALID");
  const signal = checkoutGuard(input.signal, bounds.elapsed_ms);
  const rootBounds = checkoutLimits(input.limits);
  const rootTime = checkoutGuard(input.signal, rootBounds.elapsed_ms);
  const rootGuard = {throwIfAborted() { signal.throwIfAborted(); rootTime.throwIfAborted(); }};
  const root = planRootGit(input, rootBounds, rootGuard);
  const held = await holdHistoricalGitInput(root.source, input.historicalInputDirectory, signal, input.historicalLimits);
  try {
    const plan = mergeHistorical(root, held.snapshot, rootBounds, rootGuard);
    const objects = await holdDependencyObjects(input.dependencyObjectsDirectory, bounds, signal);
    try {
      const graph = await deriveDependencyGraph(root.source, objects, bounds, signal);
      const layout = compositeLayout(plan, graph);
      assert(physicalEntryCount(layout) <= bounds.physical_entries, "SLOP_CASH_DEPENDENCY_PHYSICAL_LIMIT");
      const stage = key === "destinationParent" ? await createPreparedSourceStage(location, ".slop-dependency-git-", signal) : undefined;
      let published = false;
      try {
        const opened = stage ? undefined : await openPreparedCheckout(location);
        try {
          if (stage) await writeCheckout(stage.root, layout, {source: root.source, dependencies: objects}, signal);
          const verified = await readCheckout(stage?.root.handle ?? opened!.handle, layout, signal);
          const receipt = dependencyReceipt(plan, graph, verified.results);
          await verified.recheck();
          await objects.finish();
          await held.finish();
          signal.throwIfAborted();
          if (opened) {
            const linked = await openPreparedCheckout(location);
            try { assert(sameInode(linked.stat, opened.stat), "SLOP_CASH_ROOT_GIT_LAYOUT"); }
            finally { await linked.handle.close(); }
          }
          signal.throwIfAborted();
          const directory = stage ? await stage.publish() : location;
          published = !!stage;
          return Object.freeze({...receipt, directory});
        } finally { await opened?.handle.close(); }
      } finally { await stage?.close(published); }
    } finally { await objects.close(); }
  } finally { await held.close(); }
}
export function materializeDependencyGitCheckout(input: DependencyGitSourceInput & {readonly destinationParent: string}) {
  return dependencyCheckout(input, "destinationParent");
}
export function verifyDependencyGitCheckout(input: DependencyGitSourceInput & {readonly checkoutRoot: string}) {
  return dependencyCheckout(input, "checkoutRoot");
}
export type DependencyGitCheckoutReceipt = Awaited<ReturnType<typeof materializeDependencyGitCheckout>>;
