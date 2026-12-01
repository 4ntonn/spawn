import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod, copyFile, cp, link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm,
  symlink, writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRepositoryAcquisitionService } from "../src/acquisition.ts";
import { canonicalRepositoryData as canonical } from "../src/contracts.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import {
  materializeRootGitCheckout, materializeHistoricalGitCheckout, verifyHistoricalGitCheckout,
} from "../src/root-git-checkout.ts";
import { HISTORICAL_GIT_INPUT_LIMITS } from "../src/historical-git-input.ts";
import { verifyPreparedSource } from "../src/source-materializer.ts";
import { fixture } from "./supervisor-fixture.mjs";

const cli = fileURLToPath(new URL("../src/root-git-checkout-cli.ts", import.meta.url));
const commitPath = fileURLToPath(new URL("./fixtures/proximityprize-a15abf5.commit", import.meta.url));
const archivePath = process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH;
const inputTreePath = process.env.SLOP_CASH_SOURCE_TREE_PATH;
const inputHistoryPath = process.env.SLOP_CASH_HISTORICAL_INPUT_PATH;
const commitId = "a15abf509f39bf87781119462b81d9c5e08a6848";
const treeId = "f1b46359686d510c2463af3d4e3703286b1cfbd6";
const historicalId = "31ff7ddf9bc209ffaeab516359cd17f47d9bd6f1";
const historicalTree = "8d61e09ba57e30a72ebf47a60d54b15a8bc1730c";
const originalParent = "078e4a9fb01239ab8357de3d3211b7aa11860caa";
const gitlink = "external/zk-payments-confetti";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signal = new AbortController().signal;
const largePath = "docs/kb/_generated/declarations.json";
const largeId = "71a3ede617515dabf02ec81744aca334d3ca3b40";
const baselinePaths = [
  "ArkLib/Data/CodingTheory/ListDecodability/Bounds/Linear.lean",
  "ArkLib/Data/CodingTheory/ListDecodability/Bounds/ReedSolomon.lean",
  "ArkLib/Data/CodingTheory/ProximityGap/CapacityBounds.lean",
];
const historicalRef = "refs/spawn/history/arklib";
let base, state, manifestPath, filesPath, tree, sourceInput, historicalInputDirectory, historyManifest, historyBodies, historyPaths;

before(async () => {
  assert(archivePath && inputTreePath && inputHistoryPath,
    "Pinned real-source prerequisites are required: SLOP_CASH_SOURCE_ARCHIVE_PATH and SLOP_CASH_SOURCE_TREE_PATH and SLOP_CASH_HISTORICAL_INPUT_PATH.");
  assert.equal(spawnSync("/usr/bin/git", ["--version"], { timeout: 5_000 }).status, 0,
    "Native Git is required for the independent checkout oracle.");
  base = await mkdtemp(join(await realpath(homedir()), "slop-historical-git-test-"));
  state = await privateChild("state");
  historicalInputDirectory = join(state, "historical-input");
  const packageManifest = await readFile(join(inputHistoryPath, "manifest.json"));
  assert.equal(sha256(packageManifest), "acef352cb8837cb8b132506d5a7d27b7057977996ef1bd688113977796af4089");
  await cp(inputHistoryPath, historicalInputDirectory, { recursive: true, dereference: false });
  await chmod(historicalInputDirectory, 0o700);
  historyManifest = JSON.parse(packageManifest);
  historyBodies = new Map();
  for (const object of historyManifest.objects) {
    const body = await readFile(join(historicalInputDirectory, object.path));
    assert.equal(sha256(body), object.sha256);
    assert.equal(createHash("sha1").update(object.type + " " + body.length + "\0").update(body).digest("hex"), object.oid);
    historyBodies.set(object.oid, body);
  }
  historyPaths = walkOriginalHistoricalTrees();
  tree = JSON.parse(await readFile(inputTreePath, "utf8"));
  const archive = await readFile(archivePath);
  assert.equal(sha256(archive), "ce7b41f37ecb04e02b3f200ca96ef44541a87cb5259d3150ddec0090e6061057");
  const service = await createRepositoryAcquisitionService({
    stateDirectory: state,
    loadSource: async () => ({ archive, tree, transport: "controlled_exact_archive" }),
  });
  try {
    const { manifest } = await fixture();
    const request = { ...manifest.source.request, service_identity: service.identity };
    const receipt = await service.acquire(request, signal);
    manifest.source = { request, receipt };
    manifest.manifest_hash = await runnerHash(runnerManifestBody(manifest));
    manifestPath = join(state, "manifest.json");
    filesPath = join(state, receipt.source.files_manifest_sha256 + ".files.json");
    await writeFile(manifestPath, canonical(manifest), { mode: 0o600 });
    sourceInput = {
      manifest,
      verifiedSource: verifyPreparedSource(manifest, { archive, files_manifest: await readFile(filesPath) }),
      rootCommitBytes: await readFile(commitPath),
      signal,
    };
  } finally {
    service.close();
  }
});

after(async () => {
  if (base) await removePrivateTree(base);
});

async function privateChild(name) {
  const path = join(base, name);
  await mkdir(path, { mode: 0o700 });
  return path;
}

async function removePrivateTree(path) {
  if ((await lstat(path)).isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await removePrivateTree(join(path, entry.name));
    }
  }
  await rm(path, { recursive: true });
}

async function copyPrivateTree(source, destination) {
  await mkdir(destination, { mode: 0o700 });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name), to = join(destination, entry.name);
    if (entry.isDirectory()) await copyPrivateTree(from, to);
    else if (entry.isSymbolicLink()) await symlink(await readlink(from), to);
    else {
      await copyFile(from, to);
      await chmod(to, (await lstat(from)).mode & 0o777);
    }
  }
  await chmod(destination, 0o500);
}

function startCli(args) {
  const child = spawn(process.execPath, [cli, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (data) => { stdout += data; });
  child.stderr.on("data", (data) => { stderr += data; });
  const result = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  return { child, result };
}

function cliArgs(operation, destination, commit = commitPath) {
  return [operation, manifestPath, archivePath, filesPath, commit, destination];
}

function readReport(result) {
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  const report = JSON.parse(result.stdout);
  assert.equal(result.stdout, canonical(report) + "\n");
  return report;
}

function git(root, isolatedHome, args, { index, missing = false, input } = {}) {
  const result = spawnSync("/usr/bin/git", [
    "--no-replace-objects",
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.attributesFile=/dev/null", "-c", "protocol.allow=never",
    "-C", root,
    ...args,
  ], {
    env: {
      PATH: "/usr/bin:/bin", LANG: "C", HOME: isolatedHome, XDG_CONFIG_HOME: isolatedHome,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "",
      GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
      ...(index ? { GIT_INDEX_FILE: index } : {}),
    },
    input,
    timeout: 30_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  if (missing) assert([1, 128].includes(result.status), result.stderr.toString());
  else assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

function walkOriginalHistoricalTrees() {
  const result = [];
  const walk = (oid, prefix = "") => {
    const body = historyBodies.get(oid);
    assert(body, "The independent tree walk requires the retained raw tree " + oid);
    for (let offset = 0; offset < body.length;) {
      const modeEnd = body.indexOf(0x20, offset);
      const nameEnd = body.indexOf(0, modeEnd + 1);
      assert(modeEnd > offset && nameEnd > modeEnd && nameEnd + 21 <= body.length);
      const rawMode = body.subarray(offset, modeEnd).toString();
      const name = body.subarray(modeEnd + 1, nameEnd).toString("utf8");
      const entry = { path: prefix + name, mode: rawMode === "40000" ? "040000" : rawMode,
        type: rawMode === "40000" ? "tree" : "blob", oid: body.subarray(nameEnd + 1, nameEnd + 21).toString("hex") };
      result.push(entry);
      if (entry.type === "tree") walk(entry.oid, entry.path + "/");
      offset = nameEnd + 21;
    }
  };
  walk(historicalTree);
  assert.equal(result.length, 2159);
  return result;
}

function historicalArgs(operation, destination, packagePath = historicalInputDirectory) {
  return [operation, manifestPath, archivePath, filesPath, commitPath, packagePath, destination];
}
function historicalInput() { return { ...sourceInput, historicalInputDirectory }; }

function nativeBatch(root, home, requests) {
  const output = git(root, home, ["cat-file", "--batch"], { input: requests.join("\n") + "\n" });
  let cursor = 0;
  const result = [];
  for (const request of requests) {
    const end = output.indexOf(10, cursor);
    assert(end > cursor, request);
    const [oid, type, length] = output.subarray(cursor, end).toString().split(" ");
    assert.match(oid, /^[a-f0-9]{40}$/);
    assert(["blob", "tree", "commit"].includes(type));
    const bytes = Number(length);
    assert(Number.isSafeInteger(bytes) && bytes >= 0);
    const body = output.subarray(end + 1, end + 1 + bytes);
    assert.equal(body.length, bytes);
    assert.equal(output[end + 1 + bytes], 10);
    assert.equal(createHash("sha1").update(type + " " + bytes + "\0").update(body).digest("hex"), oid);
    result.push({ oid, type, body });
    cursor = end + 2 + bytes;
  }
  assert.equal(cursor, output.length);
  return result;
}

function measuredNativeInventory(root, home) {
  const listing = git(root, home, ["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype) %(objectsize)"])
    .toString().trim().split("\n").map((line) => {
      const [oid, type, bytes] = line.split(" ");
      return { oid, type, bytes: Number(bytes) };
    });
  const expected = new Set([commitId, treeId, historicalId, historicalTree,
    ...tree.tree.filter((entry) => entry.mode !== "160000").map((entry) => entry.sha),
    ...historyPaths.map((entry) => entry.oid)]);
  assert.equal(listing.length, 11625);
  assert.deepEqual(new Set(listing.map((entry) => entry.oid)), expected);
  const measured = [];
  for (let offset = 0; offset < listing.length;) {
    const batch = [];
    let bytes = 0;
    while (offset < listing.length && bytes + listing[offset].bytes < 12 * 1024 * 1024) {
      const object = listing[offset++];
      batch.push(object);
      bytes += object.bytes;
    }
    assert(batch.length > 0);
    const bodies = nativeBatch(root, home, batch.map((entry) => entry.oid));
    for (const [index, object] of bodies.entries()) {
      assert.deepEqual({ oid: object.oid, type: object.type, bytes: object.body.length }, batch[index]);
      measured.push({ oid: object.oid, type: object.type, bytes: object.body.length, sha256: sha256(object.body) });
    }
  }
  measured.sort((a, b) => a.oid.localeCompare(b.oid));
  return measured;
}

async function inspectHistoricalCheckout(root, receipt, home, expectedIndex) {
  const args = (...command) => git(root, home, command);
  assert.equal(args("rev-parse", "--show-toplevel").toString().trim(), root);
  assert.equal(args("rev-parse", "HEAD").toString().trim(), commitId);
  assert.equal(args("rev-parse", "HEAD^{tree}").toString().trim(), treeId);
  assert.equal(args("rev-parse", historicalRef).toString().trim(), historicalId);
  assert.equal(args("rev-parse", historicalRef + "^{tree}").toString().trim(), historicalTree);
  assert.equal(args("rev-parse", "--is-shallow-repository").toString().trim(), "true");
  assert.deepEqual(args("cat-file", "commit", "HEAD"), sourceInput.rootCommitBytes);
  assert.deepEqual(args("cat-file", "commit", historicalId), historyBodies.get(historicalId));
  assert.match(historyBodies.get(historicalId).toString(), /^parent db91471fcb5e1dd90fa638bf3b5d5eb45d0dd012$/m);
  assert.equal(await readFile(join(root, ".git", "shallow"), "utf8"), [commitId, historicalId].sort().join("\n") + "\n");
  for (const parent of [originalParent, "db91471fcb5e1dd90fa638bf3b5d5eb45d0dd012"]) git(root, home, ["cat-file", "-e", parent], { missing: true });
  const expected = tree.tree.filter((entry) => entry.type !== "tree")
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  assert.deepEqual(args("ls-files", "--stage", "-z"), Buffer.from(expected.map(
    ({ mode, sha, path }) => mode + " " + sha + " 0\t" + path + "\0").join("")));
  assert.deepEqual(args("ls-files", "-z"), Buffer.from(expected.map(({ path }) => path + "\0").join("")));
  assert.deepEqual(await readFile(join(root, ".git", "index")), expectedIndex);
  assert.equal(sha256(expectedIndex), "19e19199b1ac8d0e95f02ec146ad41f481ea587f8d97278451b0cf292c4dcf04");
  assert.equal(await readlink(join(root, "CLAUDE.md")), "AGENTS.md");
  assert.deepEqual(await readdir(join(root, gitlink)), []);
  const arklib = historyPaths.filter((entry) => entry.type === "blob" && entry.path.startsWith("ArkLib/"));
  assert.deepEqual(args("ls-tree", "-rz", "--full-tree", historicalId, "ArkLib"),
    Buffer.from(arklib.map(({ mode, type, oid, path }) => mode + " " + type + " " + oid + "\t" + path + "\0").join("")));

  const byPath = new Map(historyPaths.map((entry) => [entry.path, entry]));
  const rootBlobs = new Map(sourceInput.verifiedSource.files.map((file) => [file.git_blob_sha, file.path]));
  const expectedBody = (path) => {
    const entry = byPath.get(path);
    assert(entry?.type === "blob", path);
    return historyBodies.get(entry.oid) ?? Buffer.from(sourceInput.verifiedSource.readFile(rootBlobs.get(entry.oid)));
  };
  const policy = JSON.parse(Buffer.from(sourceInput.verifiedSource.readFile("scripts/arklib-upstream.json")));
  const policyPaths = [...new Set([...policy.files, ...policy.downstream_adaptations.map((item) => item.path), ...baselinePaths])];
  assert.equal(policy.files.length, 1152);
  for (let offset = 0; offset < policyPaths.length; offset += 128) {
    const paths = policyPaths.slice(offset, offset + 128);
    const bodies = nativeBatch(root, home, paths.map((path) => historicalId + ":" + path));
    for (const [index, body] of bodies.entries()) assert.deepEqual(body.body, expectedBody(paths[index]), paths[index]);
  }
  for (const path of [...baselinePaths, largePath]) assert.deepEqual(args("show", historicalId + ":" + path), expectedBody(path), path);
  const large = args("cat-file", "blob", largeId);
  assert.equal(large.length, 7928367);
  assert.equal(sha256(large), "ba8005ed941c595c9e24c8310c26548f4288c906999be40c9183454fd6000fbf");
  args("fsck", "--full", "--strict");
  const scratchIndex = join(home, "root.index");
  await copyFile(join(root, ".git", "index"), scratchIndex);
  await chmod(scratchIndex, 0o600);
  assert.equal(git(root, home, ["write-tree"], { index: scratchIndex }).toString().trim(), treeId);
  const inventory = measuredNativeInventory(root, home);
  const historyIds = new Set([historicalId, historicalTree, ...historyPaths.map((entry) => entry.oid)]);
  const historyInventory = inventory.filter((entry) => historyIds.has(entry.oid));
  assert.equal(historyInventory.length, 2161);
  assert.equal(sha256(canonical(historyInventory)), "7bfec73abdbc45754647baf1527cd80f1d0bb0a3d5f826128d00155add4b0712");
  assert.equal(sha256(canonical(inventory)), "bcb6f6872a49b7c83a22f7ce237eaf18c596851e7a320bfd0d987ad8e11563a2");
  assert.equal(receipt.object_inventory_sha256, sha256(canonical(inventory)));
  assert.equal(receipt.historical_snapshot.object_inventory_sha256, sha256(canonical(historyInventory)));
}

test("actual CLI assembles and reopens both authentic snapshots with an unchanged root index after relocation", async (t) => {
  const destinationParent = await privateChild("complete-output");
  const rootParent = await privateChild("root-comparison");
  const home = await privateChild("git-home");
  const root = await materializeRootGitCheckout({ ...sourceInput, destinationParent: rootParent });
  const index = await readFile(join(root.directory, ".git", "index"));
  const receipt = readReport(await startCli(historicalArgs("materialize-history", destinationParent)).result);
  assert.equal(receipt.schema_version, "spawn.slop-cash.historical-git-checkout.v1");
  assert.equal(receipt.scope, "root_with_historical_snapshot");
  assert.equal(receipt.execution_admitted, false);
  assert.equal(receipt.compiler_artifacts, "not_prepared");
  assert.equal(receipt.offline_qualification, "required");
  assert.equal(receipt.unresolved_lake_checkout_count, 20);
  assert.equal(receipt.unresolved_gitlink_checkout_count, 4);
  assert.equal(receipt.object_count, 11625);
  assert.deepEqual(receipt.shallow_boundaries, [commitId, historicalId].sort());
  assert.deepEqual(receipt.historical_snapshot, {
    state: "complete", repository: "https://github.com/Verified-zkEVM/ArkLib", commit: historicalId,
    tree: historicalTree, original_parent_commits: ["db91471fcb5e1dd90fa638bf3b5d5eb45d0dd012"],
    ancestry_included: false, ref: historicalRef, policy_path: "scripts/arklib-upstream.json",
    policy_sha256: "c4d0a19d672bcc505726dc1fcef83d0b2b17d8004f41dc42a7fc7be7e2a72044",
    input_manifest_sha256: "acef352cb8837cb8b132506d5a7d27b7057977996ef1bd688113977796af4089",
    object_count: 2161, object_inventory_sha256: "7bfec73abdbc45754647baf1527cd80f1d0bb0a3d5f826128d00155add4b0712",
  });
  await inspectHistoricalCheckout(receipt.directory, receipt, home, index);
  assert.deepEqual(await readFile(join(root.directory, ".git", "index")), index);
  assert.equal(root.scope, "root_only");
  git(root.directory, home, ["cat-file", "-e", historicalId], { missing: true });
  await removePrivateTree(rootParent);
  const relocated = join(base, "relocated");
  await copyPrivateTree(receipt.directory, relocated);
  for (const path of ["lean-toolchain", ".git/index", ".git/objects/" + largeId.slice(0, 2) + "/" + largeId.slice(2)]) {
    const original = await lstat(join(receipt.directory, path), { bigint: true });
    const copy = await lstat(join(relocated, path), { bigint: true });
    assert(original.ino !== copy.ino || original.dev !== copy.dev, path);
    assert.equal(copy.nlink, 1n);
  }
  await removePrivateTree(destinationParent);
  await assert.rejects(lstat(receipt.directory), { code: "ENOENT" });
  await inspectHistoricalCheckout(relocated, receipt, home, index);
  const reopened = readReport(await startCli(historicalArgs("verify-history", relocated)).result);
  assert.deepEqual(reopened, { ...receipt, directory: relocated });
  const tight = await verifyHistoricalGitCheckout({ ...historicalInput(), checkoutRoot: relocated,
    limits: { object_count: 11625 }, historicalLimits: { manifest_bytes: 792475, object_count: 2161,
      path_count: 2159, object_bytes: 7928367, supplied_bytes: 11289605, path_depth: 8, path_bytes: 103 } });
  assert.deepEqual(tight, reopened);
  t.diagnostic(canonical({ root_object_inventory_sha256: root.object_inventory_sha256,
    historical_snapshot: receipt.historical_snapshot, object_count: receipt.object_count,
    object_inventory_sha256: receipt.object_inventory_sha256, index_sha256: receipt.index_sha256 }));
  await provePublishedCorruption(relocated);
});

async function replaceBytes(path, bytes, mode = 0o400) {
  await chmod(path, 0o600);
  await writeFile(path, bytes);
  await chmod(path, mode);
}

async function provePublishedCorruption(checkoutRoot) {
  const verify = () => verifyHistoricalGitCheckout({ ...historicalInput(), checkoutRoot });
  const gitDirectory = join(checkoutRoot, ".git");
  for (const path of ["shallow", "index", historicalRef, "objects/" + historicalId.slice(0, 2) + "/" + historicalId.slice(2)]) {
    const file = join(gitDirectory, path);
    const original = await readFile(file);
    const changed = Buffer.from(original);
    if (path === "index") {
      changed.writeUInt32BE(0o100755, 12 + 24);
      createHash("sha1").update(changed.subarray(0, -20)).digest().copy(changed, changed.length - 20);
    } else changed[0] ^= 1;
    await replaceBytes(file, changed);
    await assert.rejects(verify(), (error) => ["SLOP_CASH_ROOT_GIT_METADATA", "SLOP_CASH_ROOT_GIT_OBJECT"].includes(error.code), path);
    await replaceBytes(file, original);
  }
  const info = join(gitDirectory, "objects", "info");
  await chmod(dirname(info), 0o700);
  await mkdir(info, { mode: 0o700 });
  await writeFile(join(info, "alternates"), state + "\n");
  await chmod(dirname(info), 0o500);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_LAYOUT" });
  await chmod(dirname(info), 0o700);
  await rm(info, { recursive: true });
  await chmod(dirname(info), 0o500);
}

async function writeManifest(value) {
  const bytes = Buffer.from(canonical(value));
  await writeFile(join(historicalInputDirectory, "manifest.json"), bytes);
  await writeFile(join(historicalInputDirectory, "manifest.sha256"), sha256(bytes) + "  manifest.json\n");
}
async function assertNoPublication(destinationParent, patch = {}, code) {
  await assert.rejects(materializeHistoricalGitCheckout({ ...historicalInput(), destinationParent, ...patch }),
    code ? { code } : (error) => typeof error.code === "string");
  assert.deepEqual(await readdir(destinationParent), []);
}

test("rejects missing, corrupt, malformed and wrongly typed raw historical bodies without a fallback", async (t) => {
  const destination = await privateChild("body-rejections");
  const ordinary = historyManifest.objects.find((entry) => entry.type === "blob" && entry.oid !== largeId);
  const nested = historyManifest.objects.find((entry) => entry.type === "tree" && entry.oid !== historicalTree);
  for (const [name, oid] of [["commit", historicalId], ["root tree", historicalTree], ["nested tree", nested.oid],
    ["ordinary blob", ordinary.oid], ["large recovered blob", largeId]]) {
    await t.test("missing " + name, async () => {
      const record = historyManifest.objects.find((entry) => entry.oid === oid);
      const path = join(historicalInputDirectory, record.path), saved = join(state, "saved-body");
      await rename(path, saved);
      try { await assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_INPUT_LAYOUT"); }
      finally { await rename(saved, path); }
    });
  }
  for (const [name, oid] of [["corrupt commit", historicalId], ["malformed tree", historicalTree], ["corrupt blob", ordinary.oid]]) {
    await t.test(name, async () => {
      const record = historyManifest.objects.find((entry) => entry.oid === oid);
      const path = join(historicalInputDirectory, record.path), body = historyBodies.get(oid);
      const changed = Buffer.from(body); changed[0] ^= 1;
      await writeFile(path, changed);
      try { await assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_OBJECT_ID"); }
      finally { await writeFile(path, body); }
    });
  }
  await t.test("wrong declared object type", async () => {
    const changed = structuredClone(historyManifest);
    const record = changed.objects.find((entry) => entry.oid === ordinary.oid);
    const previousPath = join(historicalInputDirectory, record.path);
    record.type = "tree"; record.path = "objects/tree/" + record.oid;
    changed.objects.sort((a, b) => (a.type + a.oid).localeCompare(b.type + b.oid));
    const nextPath = join(historicalInputDirectory, record.path);
    await rename(previousPath, nextPath);
    await writeManifest(changed);
    try { await assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_OBJECT_ID"); }
    finally { await rename(nextPath, previousPath); await writeManifest(historyManifest); }
  });
  const result = await startCli(historicalArgs("materialize-history", destination, join(state, "missing-package"))).result;
  assert.equal(result.code, 1); assert.equal(result.stdout, "");
  assert.deepEqual(await readdir(destination), []);
});

test("checks every manifest claim against independently measured historical closure", async (t) => {
  const destination = await privateChild("claim-rejections");
  const mutations = [
    ["false closure", (m) => { m.snapshot_object_closure_verified = false; }],
    ["wrong root archive", (m) => { m.base_source.archive.sha256 = "0".repeat(64); }],
    ["wrong historical revision", (m) => { m.snapshot.commit = commitId; }],
    ["wrong historical tree", (m) => { m.snapshot.tree = treeId; }],
    ["wrong parents", (m) => { m.snapshot.original_parent_commits = []; }],
    ["wrong shallow boundary", (m) => { m.snapshot.required_shallow_boundary = commitId; }],
    ["false ancestry", (m) => { m.snapshot.ancestry_included = true; }],
    ["extra top-level key", (m) => { m.verified = true; }],
    ["duplicate object", (m) => { m.objects.splice(1, 0, m.objects[0]); }],
    ["duplicate reuse", (m) => { m.reused_blobs.splice(1, 0, m.reused_blobs[0]); }],
    ["wrong body hash", (m) => { m.objects[0].sha256 = "0".repeat(64); }],
    ["wrong body size", (m) => { m.objects[0].bytes += 1; }],
    ["unsafe object path", (m) => { m.objects[0].path = "../manifest.json"; }],
    ["unsafe historical path", (m) => { m.historical_paths[0].path = "../escape"; }],
    ["wrong historical mode", (m) => { m.historical_paths[1].mode = "100755"; }],
    ["wrong historical OID", (m) => { m.historical_paths[1].oid = "0".repeat(40); }],
    ["missing historical path", (m) => { m.historical_paths.pop(); }],
    ["wrong reuse path", (m) => { m.reused_blobs[0].archive_path = "lean-toolchain"; }],
    ["wrong reuse bytes", (m) => { m.reused_blobs[0].bytes++; }],
    ["wrong reuse hash", (m) => { m.reused_blobs[0].sha256 = "0".repeat(64); }],
    ...Object.keys(historyManifest.totals).map((key) => ["wrong total " + key, (m) => { m.totals[key]++; }]),
  ];
  for (const [name, mutate] of mutations) await t.test(name, async () => {
    const changed = structuredClone(historyManifest); mutate(changed); await writeManifest(changed);
    try { await assertNoPublication(destination); }
    finally { await writeManifest(historyManifest); }
  });
  await t.test("valid unreachable extra object", async () => {
    const body = Buffer.from("extra unreachable object\n");
    const oid = createHash("sha1").update("blob " + body.length + "\0").update(body).digest("hex");
    const record = { type: "blob", oid, bytes: body.length, sha256: sha256(body), path: "objects/blob/" + oid };
    const changed = structuredClone(historyManifest); changed.objects.push(record);
    changed.objects.sort((a, b) => (a.type + a.oid).localeCompare(b.type + b.oid));
    await writeFile(join(historicalInputDirectory, record.path), body); await writeManifest(changed);
    try { await assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_EXTRA_OBJECT"); }
    finally { await rm(join(historicalInputDirectory, record.path)); await writeManifest(historyManifest); }
  });
  await t.test("extra undeclared filesystem entry", async () => {
    const extra = join(historicalInputDirectory, "objects", "blob", "extra"); await writeFile(extra, "extra");
    try { await assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_INPUT_LAYOUT"); }
    finally { await rm(extra); }
  });
});

test("enforces each historical ceiling and rejects raised limits before publication", async (t) => {
  const destination = await privateChild("limit-rejections");
  for (const key of Object.keys(HISTORICAL_GIT_INPUT_LIMITS)) {
    await t.test(key, () => assertNoPublication(destination, { historicalLimits: { [key]: 1 } }));
    await t.test(key + " cannot increase", () => assertNoPublication(destination,
      { historicalLimits: { [key]: HISTORICAL_GIT_INPUT_LIMITS[key] + 1 } }, "SLOP_CASH_HISTORY_LIMIT_INVALID"));
  }
  await assertNoPublication(destination, { historicalLimits: { unknown: 1 } }, "SLOP_CASH_HISTORY_LIMIT_INVALID");
  await assertNoPublication(destination, { limits: { object_count: 11624 } }, "SLOP_CASH_ROOT_GIT_OBJECT_LIMIT");
  await assertNoPublication(destination, { verifiedSource: { ...sourceInput.verifiedSource } }, "SLOP_CASH_SOURCE_UNVERIFIED");
  const { historicalInputDirectory: omitted, ...input } = historicalInput();
  await assert.rejects(materializeHistoricalGitCheckout({ ...input, destinationParent: destination }));
  assert.deepEqual(await readdir(destination), []);
});

async function withReadHook(oid, action, run) {
  const object = historyManifest.objects.find((entry) => entry.oid === oid);
  const path = join(historicalInputDirectory, object.path);
  const handle = await open(path, "r");
  const inode = (await handle.stat({ bigint: true })).ino;
  const prototype = Object.getPrototypeOf(handle), read = prototype.read;
  await handle.close();
  let fired = false;
  prototype.read = async function (...args) {
    const result = await read.apply(this, args);
    if (!fired && (await this.stat({ bigint: true })).ino === inode) { fired = true; await action(path); }
    return result;
  };
  try { await run(); assert.equal(fired, true); }
  finally { prototype.read = read; }
}

test("rejects symlink, hardlink, special and swapped historical input paths", async (t) => {
  const destination = await privateChild("path-rejections");
  const ordinary = historyManifest.objects.find((entry) => entry.type === "blob");
  const targets = ["manifest.json", ordinary.path, "objects/blob"];
  for (const relative of targets) await t.test("symlink " + relative, async () => {
    const path = join(historicalInputDirectory, relative), moved = join(state, "saved-path");
    await rename(path, moved); await symlink(moved, path);
    try { await assertNoPublication(destination); }
    finally { await rm(path); await rename(moved, path); }
  });
  const linked = join(state, "linked-package"); await symlink(historicalInputDirectory, linked);
  await assertNoPublication(destination, { historicalInputDirectory: linked }); await rm(linked);
  const shared = join(state, "shared-parent"); await mkdir(shared, { mode: 0o700 });
  await chmod(shared, 0o777);
  await assertNoPublication(destination, { historicalInputDirectory: shared }, "SLOP_CASH_HISTORY_INPUT_PATH");
  await chmod(shared, 0o700);
  const raw = join(historicalInputDirectory, ordinary.path), extraLink = join(state, "extra-link");
  await link(raw, extraLink);
  try { await assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_INPUT_FILE"); }
  finally { await rm(extraLink); }
  await t.test("directory in place of raw body", async () => {
    const moved = join(state, "saved-body"); await rename(raw, moved); await mkdir(raw);
    try { await assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_INPUT_FILE"); }
    finally { await rm(raw, { recursive: true }); await rename(moved, raw); }
  });
  await t.test("body link substituted during read", async () => {
    const moved = join(state, "read-moved-body");
    try {
      await withReadHook(ordinary.oid, async (path) => { await rename(path, moved); await symlink(moved, path); },
        () => assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_INPUT_CHANGED"));
    } finally { await rm(raw); await rename(moved, raw); }
  });
  await t.test("package root substituted during read", async () => {
    const moved = join(state, "read-moved-package");
    try {
      await withReadHook(ordinary.oid, async () => {
        await rename(historicalInputDirectory, moved); await mkdir(historicalInputDirectory, { mode: 0o700 });
        await writeFile(join(historicalInputDirectory, "keep"), "replacement");
      }, () => assertNoPublication(destination, {}, "SLOP_CASH_HISTORY_INPUT_CHANGED"));
      assert.equal(await readFile(join(historicalInputDirectory, "keep"), "utf8"), "replacement");
    } finally { await rm(historicalInputDirectory, { recursive: true }); await rename(moved, historicalInputDirectory); }
  });
});

test("interruption during actual historical input reading creates no stage", async () => {
  const destination = await privateChild("input-interruption");
  const controller = new AbortController(), reason = new Error("interrupted during historical body read");
  const object = historyManifest.objects.find((entry) => entry.type === "blob");
  await withReadHook(object.oid, async () => controller.abort(reason), async () => {
    await assert.rejects(materializeHistoricalGitCheckout({ ...historicalInput(), destinationParent: destination,
      signal: controller.signal }), (error) => error === reason);
  });
  assert.deepEqual(await readdir(destination), []);
});

async function activeFile(parent) {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const name = (await readdir(parent)).find((entry) => entry.startsWith(".slop-root-git-"));
    if (name) {
      const path = join(parent, name, "source.stage", "lean-toolchain");
      try { if (((await lstat(path)).mode & 0o777) === 0o400) return path; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    await setTimeout(10);
  }
  assert.fail("The historical CLI never exposed an unfinished source.stage file.");
}

test("SIGTERM during a complete-history CLI write emits no receipt or checkout", async () => {
  const destination = await privateChild("write-interruption");
  const { child, result } = startCli(historicalArgs("materialize-history", destination));
  try {
    await activeFile(destination); assert(child.kill("SIGTERM"));
    assert.deepEqual(await result, { code: 1, signal: null, stdout: "", stderr: '{"error":"SLOP_CASH_ROOT_GIT_INTERRUPTED"}\n' });
    assert.deepEqual(await readdir(destination), []);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await result;
  }
});
