import { canonicalRepositoryData as canonical, REPOSITORY_SOURCE_PROFILE as PROFILE } from "./contracts.ts";
import { gitId, objectHeader, sha256, type GitObjectIdentity, type GitObjectKind, type PreparedGitObject } from "./git-object.ts";
import { closed, RunnerError, runnerAssert as assert } from "./runner-contracts.ts";
import type { VerifiedPreparedSource } from "./source-materializer.ts";
import type { PreparationGuard } from "./source-stage.ts";
import { openGitInput } from "./git-input-directory.ts";

export const HISTORICAL_GIT_PIN = Object.freeze({
  policy_path: "scripts/arklib-upstream.json",
  repository: "https://github.com/Verified-zkEVM/ArkLib",
  commit: "31ff7ddf9bc209ffaeab516359cd17f47d9bd6f1",
  tree: "8d61e09ba57e30a72ebf47a60d54b15a8bc1730c",
  commit_sha256: "ff972a79f5641bbf50d33ff3f15a0ae3524d4c5103605dbd71b58d0bada6fa6e",
  ref: "refs/spawn/history/arklib",
});
export const HISTORICAL_GIT_INPUT_LIMITS = Object.freeze({
  manifest_bytes: 2 * 1024 * 1024,
  object_bytes: PROFILE.acquisition_limits.file_bytes,
  supplied_bytes: 32 * 1024 * 1024,
  raw_object_bytes: 64 * 1024 * 1024,
  object_count: 4096,
  path_count: 4096,
  path_bytes: 1024,
  path_depth: 64,
});
export type HistoricalGitInputLimits = { -readonly [K in keyof typeof HISTORICAL_GIT_INPUT_LIMITS]: number };
export interface HistoricalGitSnapshot {
  readonly objects: ReadonlyMap<string, PreparedGitObject>;
  readonly inputManifestSha256: string;
  readonly parents: readonly string[];
}

const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function inputLimits(input?: Partial<HistoricalGitInputLimits>): HistoricalGitInputLimits {
  const result: HistoricalGitInputLimits = { ...HISTORICAL_GIT_INPUT_LIMITS };
  if (input === undefined) return result;
  assert(input !== null && typeof input === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(input)), "SLOP_CASH_HISTORY_LIMIT_INVALID");
  for (const key of Reflect.ownKeys(input)) {
    assert(typeof key === "string" && Object.hasOwn(result, key), "SLOP_CASH_HISTORY_LIMIT_INVALID");
    const value = Object.getOwnPropertyDescriptor(input, key)!;
    const name = key as keyof HistoricalGitInputLimits;
    assert("value" in value && Number.isSafeInteger(value.value) && value.value >= 0 &&
      value.value <= result[name], "SLOP_CASH_HISTORY_LIMIT_INVALID");
    result[name] = value.value;
  }
  return result;
}

function utf8(bytes: Uint8Array) {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new RunnerError("SLOP_CASH_HISTORY_ENCODING"); }
}

function pathName(path: string, bounds: HistoricalGitInputLimits) {
  assert(path.length > 0 && Buffer.byteLength(path) <= bounds.path_bytes &&
    path.split("/").length <= bounds.path_depth && !/[\\\u0000-\u001f\u007f]/.test(path) &&
    path.split("/").every((name) => name && name !== "." && name !== ".." &&
      name.toLowerCase() !== ".git" && Buffer.byteLength(name) <= 255), "SLOP_CASH_HISTORY_PATH");
}

function identity(record: Record<string, unknown>, bounds: HistoricalGitInputLimits): GitObjectIdentity {
  assert((record.type === "blob" || record.type === "tree" || record.type === "commit") &&
    typeof record.oid === "string" && /^[a-f0-9]{40}$/.test(record.oid) &&
    typeof record.sha256 === "string" && /^[a-f0-9]{64}$/.test(record.sha256) &&
    Number.isSafeInteger(record.bytes) && Number(record.bytes) >= 0 && Number(record.bytes) <= bounds.object_bytes,
  "SLOP_CASH_HISTORY_OBJECT_RECORD");
  return { oid: record.oid, type: record.type, bytes: Number(record.bytes), sha256: record.sha256 };
}

interface HistoricalPath { mode: string; oid: string; path: string; type: "blob" | "tree" }

function historicalPaths(
  objects: ReadonlyMap<string, PreparedGitObject>, bounds: HistoricalGitInputLimits, signal: PreparationGuard,
) {
  const paths: HistoricalPath[] = [];
  const visited = new Set<string>([HISTORICAL_GIT_PIN.commit]);
  const active = new Set<string>();
  const walk = (oid: string, parent: string) => {
    signal.throwIfAborted();
    assert(!active.has(oid), "SLOP_CASH_HISTORY_TREE_CYCLE");
    const object = objects.get(oid);
    assert(object?.identity.type === "tree" && "bytes" in object.body, "SLOP_CASH_HISTORY_CLOSURE");
    active.add(oid);
    visited.add(oid);
    const body = object.body.bytes;
    let offset = 0, prior: Buffer | undefined;
    const names = new Set<string>();
    while (offset < body.length) {
      signal.throwIfAborted();
      const space = body.indexOf(32, offset), nul = body.indexOf(0, space + 1);
      assert(space > offset && nul > space + 1 && nul + 21 <= body.length, "SLOP_CASH_HISTORY_TREE");
      const mode = body.subarray(offset, space).toString("ascii");
      assert(Buffer.from(mode).equals(body.subarray(offset, space)) &&
        ["40000", "100644", "100755", "120000"].includes(mode), "SLOP_CASH_HISTORY_TREE");
      const rawName = body.subarray(space + 1, nul);
      const name = utf8(rawName);
      assert(!name.includes("/") && !names.has(name), "SLOP_CASH_HISTORY_PATH");
      names.add(name);
      const path = parent ? parent + "/" + name : name;
      pathName(path, bounds);
      const ordered = mode === "40000" ? Buffer.concat([rawName, Buffer.from("/")]) : rawName;
      assert(prior === undefined || Buffer.compare(prior, ordered) < 0, "SLOP_CASH_HISTORY_TREE_ORDER");
      prior = ordered;
      const child = body.subarray(nul + 1, nul + 21).toString("hex");
      const type = mode === "40000" ? "tree" : "blob";
      assert(objects.get(child)?.identity.type === type, "SLOP_CASH_HISTORY_CLOSURE");
      assert(paths.length < bounds.path_count, "SLOP_CASH_HISTORY_PATH_LIMIT");
      paths.push({ mode: mode === "40000" ? "040000" : mode, oid: child, path, type });
      visited.add(child);
      if (type === "tree") walk(child, path);
      offset = nul + 21;
    }
    active.delete(oid);
  };
  walk(HISTORICAL_GIT_PIN.tree, "");
  assert(visited.size === objects.size, "SLOP_CASH_HISTORY_EXTRA_OBJECT");
  return paths.sort((a, b) => compare(a.path, b.path));
}

export async function holdHistoricalGitInput(
  source: VerifiedPreparedSource, directory: string, signal: PreparationGuard,
  overrides?: Partial<HistoricalGitInputLimits>,
) {
  signal.throwIfAborted();
  const bounds = inputLimits(overrides);
  const policy = closed(JSON.parse(utf8(source.readFile(HISTORICAL_GIT_PIN.policy_path))),
    ["repository", "revision", "files", "downstream_adaptations"]);
  assert(policy.repository === HISTORICAL_GIT_PIN.repository && policy.revision === HISTORICAL_GIT_PIN.commit,
    "SLOP_CASH_HISTORY_POLICY");
  const input = await openGitInput(directory, signal);
  try {
    await input.names(input.root, ["manifest.json", "manifest.sha256", "objects"]);
    const manifestBytes = await input.read(input.root, "manifest.json", bounds.manifest_bytes);
    let parsed: unknown;
    try { parsed = JSON.parse(utf8(manifestBytes)); }
    catch { throw new RunnerError("SLOP_CASH_HISTORY_MANIFEST"); }
    assert(canonical(parsed) === utf8(manifestBytes), "SLOP_CASH_HISTORY_MANIFEST");
    const manifest = closed(parsed, ["schema_version", "base_source", "snapshot", "objects", "reused_blobs",
      "historical_paths", "snapshot_object_closure_verified", "totals", "execution_admitted"]);
    const inputManifestSha256 = sha256(manifestBytes);
    assert((await input.read(input.root, "manifest.sha256", 128)).equals(
      Buffer.from(inputManifestSha256 + "  manifest.json\n")), "SLOP_CASH_HISTORY_MANIFEST_DIGEST");
    assert(manifest.schema_version === "spawn.slop-cash.historical-source-input.v1" &&
      manifest.execution_admitted === false && manifest.snapshot_object_closure_verified === true,
    "SLOP_CASH_HISTORY_MANIFEST");
    assert(canonical(manifest.base_source) === canonical({
      repository: PROFILE.repository.repository, commit: PROFILE.repository.commit, tree: PROFILE.repository.tree,
      archive: { name: "proximityprize-" + PROFILE.repository.commit.slice(0, 7) + ".tar.gz",
        bytes: source.archive.compressed_bytes, sha256: source.archive.sha256 },
    }), "SLOP_CASH_HISTORY_BASE_SOURCE");
    assert(Array.isArray(manifest.objects) && Array.isArray(manifest.reused_blobs) &&
      manifest.objects.length + manifest.reused_blobs.length <= bounds.object_count &&
      Array.isArray(manifest.historical_paths) && manifest.historical_paths.length <= bounds.path_count,
    "SLOP_CASH_HISTORY_OBJECT_LIMIT");

    const objects = new Map<string, PreparedGitObject>();
    const supplied = new Map<GitObjectKind, Map<string, GitObjectIdentity>>([
      ["blob", new Map()], ["commit", new Map()], ["tree", new Map()],
    ]);
    let declaredBytes = 0, previous = "";
    for (const item of manifest.objects) {
      signal.throwIfAborted();
      const record = closed(item, ["type", "oid", "bytes", "sha256", "path"]);
      const value = identity(record, bounds);
      const key = value.type + "/" + value.oid;
      assert(key > previous && record.path === "objects/" + key, "SLOP_CASH_HISTORY_OBJECT_RECORD");
      previous = key;
      declaredBytes += value.bytes;
      assert(declaredBytes <= bounds.supplied_bytes, "SLOP_CASH_HISTORY_SUPPLIED_LIMIT");
      supplied.get(value.type)!.set(value.oid, value);
    }
    const objectRoot = await input.child(input.root, "objects");
    await input.names(objectRoot, supplied.keys());
    let suppliedBytes = 0, rawBytes = 0;
    const add = (object: PreparedGitObject) => {
      signal.throwIfAborted();
      assert(!objects.has(object.identity.oid), "SLOP_CASH_HISTORY_OBJECT_DUPLICATE");
      rawBytes += objectHeader(object.identity.type, object.identity.bytes).length + object.identity.bytes;
      assert(objects.size < bounds.object_count && rawBytes <= bounds.raw_object_bytes,
        "SLOP_CASH_HISTORY_OBJECT_LIMIT");
      objects.set(object.identity.oid, object);
    };
    for (const [kind, records] of supplied) {
      const folder = await input.child(objectRoot, kind);
      await input.names(folder, records.keys());
      for (const expected of records.values()) {
        const body = await input.read(folder, expected.oid, Math.min(expected.bytes, bounds.object_bytes));
        assert(body.length === expected.bytes && sha256(body) === expected.sha256 &&
          gitId(kind, body) === expected.oid, "SLOP_CASH_HISTORY_OBJECT_ID");
        suppliedBytes += body.length;
        assert(suppliedBytes <= bounds.supplied_bytes, "SLOP_CASH_HISTORY_SUPPLIED_LIMIT");
        add({ identity: { oid: gitId(kind, body), type: kind, bytes: body.length, sha256: sha256(body) }, body: { bytes: body } });
      }
    }
    const sourceFiles = new Map(source.files.map((file) => [file.path, file]));
    let reusedBytes = 0;
    previous = "";
    for (const item of manifest.reused_blobs) {
      const record = closed(item, ["type", "oid", "bytes", "sha256", "archive_path"]);
      const expected = identity(record, bounds);
      assert(expected.type === "blob" && expected.oid > previous && typeof record.archive_path === "string",
        "SLOP_CASH_HISTORY_REUSE");
      previous = expected.oid;
      const file = sourceFiles.get(record.archive_path);
      assert(file?.git_blob_sha === expected.oid && file.bytes === expected.bytes && file.sha256 === expected.sha256,
        "SLOP_CASH_HISTORY_REUSE");
      const bytes = source.readFile(file.path);
      assert(gitId("blob", bytes) === expected.oid && bytes.length === expected.bytes && sha256(bytes) === expected.sha256,
        "SLOP_CASH_HISTORY_REUSE");
      reusedBytes += bytes.length;
      add({ identity: { type: "blob", oid: gitId("blob", bytes), bytes: bytes.length, sha256: sha256(bytes) },
        body: { sourcePath: file.path } });
    }
    const original = objects.get(HISTORICAL_GIT_PIN.commit);
    assert(original?.identity.type === "commit" && "bytes" in original.body &&
      original.identity.sha256 === HISTORICAL_GIT_PIN.commit_sha256 &&
      original.body.bytes.subarray(0, 46).equals(Buffer.from("tree " + HISTORICAL_GIT_PIN.tree + "\n")),
    "SLOP_CASH_HISTORY_COMMIT");
    const parents = [...utf8(original.body.bytes).matchAll(/^parent ([a-f0-9]{40})$/gm)].map((match) => match[1]);
    assert(canonical(manifest.snapshot) === canonical({
      repository: HISTORICAL_GIT_PIN.repository.slice("https://github.com/".length),
      commit: HISTORICAL_GIT_PIN.commit, tree: HISTORICAL_GIT_PIN.tree,
      ancestry_included: false, original_parent_commits: parents,
      required_shallow_boundary: HISTORICAL_GIT_PIN.commit,
    }), "SLOP_CASH_HISTORY_SNAPSHOT");
    const paths = historicalPaths(objects, bounds, signal);
    assert(canonical(manifest.historical_paths) === canonical(paths), "SLOP_CASH_HISTORY_PATH_INDEX");
    const blobRecords = supplied.get("blob")!;
    assert(canonical(manifest.totals) === canonical({
      commit_objects: supplied.get("commit")!.size,
      tree_objects: supplied.get("tree")!.size,
      historical_blob_paths: paths.filter((entry) => entry.type === "blob").length,
      supplied_objects: manifest.objects.length,
      supplied_object_bytes: suppliedBytes,
      supplied_blob_objects: blobRecords.size,
      supplied_blob_bytes: [...blobRecords.values()].reduce((sum, value) => sum + value.bytes, 0),
      reused_blob_objects: manifest.reused_blobs.length,
      reused_blob_bytes: reusedBytes,
    }), "SLOP_CASH_HISTORY_TOTALS");
    const snapshot: HistoricalGitSnapshot = { objects, inputManifestSha256, parents: Object.freeze(parents) };
    return { snapshot, finish: input.finish, close: input.close };
  } catch (error) {
    await input.close();
    throw error;
  }
}

export async function verifyHistoricalGitInput(
  source: VerifiedPreparedSource, directory: string, signal: PreparationGuard,
  overrides?: Partial<HistoricalGitInputLimits>,
): Promise<HistoricalGitSnapshot> {
  const held = await holdHistoricalGitInput(source, directory, signal, overrides);
  try {
    await held.finish();
    signal.throwIfAborted();
    return held.snapshot;
  } finally { await held.close(); }
}
