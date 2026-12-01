import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm,
  symlink, writeFile,
} from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createRepositoryAcquisitionService } from "../src/acquisition.ts";
import { canonicalRepositoryData as canonical } from "../src/contracts.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import {
  materializeRootGitCheckout, ROOT_GIT_CHECKOUT_LIMITS, verifyRootGitCheckout,
} from "../src/root-git-checkout.ts";
import { verifyPreparedSource } from "../src/source-materializer.ts";
import { fixture } from "./supervisor-fixture.mjs";

const cli = fileURLToPath(new URL("../src/root-git-checkout-cli.ts", import.meta.url));
const commitPath = fileURLToPath(new URL("./fixtures/proximityprize-a15abf5.commit", import.meta.url));
const archivePath = process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH;
const inputTreePath = process.env.SLOP_CASH_SOURCE_TREE_PATH;
const commitId = "a15abf509f39bf87781119462b81d9c5e08a6848";
const treeId = "f1b46359686d510c2463af3d4e3703286b1cfbd6";
const historicalId = "31ff7ddf9bc209ffaeab516359cd17f47d9bd6f1";
const historicalTree = "8d61e09ba57e30a72ebf47a60d54b15a8bc1730c";
const originalParent = "078e4a9fb01239ab8357de3d3211b7aa11860caa";
const gitlink = "external/zk-payments-confetti";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signal = new AbortController().signal;
let base, state, manifestPath, filesPath, tree, sourceInput;

before(async () => {
  assert(archivePath && inputTreePath,
    "Pinned real-source prerequisites are required: SLOP_CASH_SOURCE_ARCHIVE_PATH and SLOP_CASH_SOURCE_TREE_PATH.");
  assert.equal(spawnSync("/usr/bin/git", ["--version"], { timeout: 5_000 }).status, 0,
    "Native Git is required for the independent checkout oracle.");
  base = await mkdtemp(join(await realpath(homedir()), "slop-root-git-test-"));
  state = await privateChild("state");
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

function git(root, isolatedHome, args, { index, missing = false } = {}) {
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
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  if (missing) assert([1, 128].includes(result.status), result.stderr.toString());
  else assert.equal(result.status, 0, result.stderr.toString());
  return result.stdout;
}

async function inspectNativeGit(root, receipt, home, index) {
  const args = (...command) => git(root, home, command);
  assert.equal(args("rev-parse", "--show-toplevel").toString().trim(), root);
  assert.equal(args("rev-parse", "HEAD").toString().trim(), commitId);
  assert.equal(args("rev-parse", "HEAD^{tree}").toString().trim(), treeId);
  assert.equal(args("rev-parse", "--is-shallow-repository").toString().trim(), "true");
  assert.deepEqual(args("cat-file", "commit", "HEAD"), sourceInput.rootCommitBytes);
  assert.match(sourceInput.rootCommitBytes.toString(), new RegExp("^parent " + originalParent + "$", "m"));
  assert.equal(await readFile(join(root, ".git", "HEAD"), "utf8"), commitId + "\n");
  assert.equal(await readFile(join(root, ".git", "shallow"), "utf8"), commitId + "\n");
  assert.equal(git(root, home, ["cat-file", "-e", historicalId], { missing: true }).length, 0);
  assert.equal(git(root, home, ["cat-file", "-e", historicalTree], { missing: true }).length, 0);
  assert.equal(git(root, home, ["cat-file", "-e", originalParent], { missing: true }).length, 0);

  const expected = tree.tree.filter((entry) => entry.type !== "tree")
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  assert.deepEqual(args("ls-files", "--stage", "-z"),
    Buffer.from(expected.map(({ mode, sha, path }) => mode + " " + sha + " 0\t" + path + "\0").join("")));
  assert.deepEqual(args("ls-files", "-z"), Buffer.from(expected.map(({ path }) => path + "\0").join("")));
  const expectedObjects = new Set([commitId, treeId,
    ...tree.tree.filter((entry) => entry.mode !== "160000").map((entry) => entry.sha)]);
  const objects = args("cat-file", "--batch-all-objects", "--batch-check=%(objectname)").toString().trim().split("\n");
  assert.deepEqual(new Set(objects), expectedObjects);
  assert.equal(objects.length, receipt.object_count);

  const symlinkEntry = expected.find((entry) => entry.path === "CLAUDE.md");
  assert.equal(symlinkEntry.mode, "120000");
  assert((await lstat(join(root, "CLAUDE.md"))).isSymbolicLink());
  const target = await readlink(join(root, "CLAUDE.md"), { encoding: "buffer" });
  assert.deepEqual(target, args("cat-file", "blob", symlinkEntry.sha));
  assert.deepEqual(target, Buffer.from("AGENTS.md"));
  const linkEntry = expected.find((entry) => entry.path === gitlink);
  assert.equal(linkEntry.mode, "160000");
  assert.equal(linkEntry.sha, "0d13b4211cd6aa76111b8d7b5c9aeb9097cb6e7b");
  assert.deepEqual(await readdir(join(root, gitlink)), []);
  assert((await lstat(join(root, gitlink))).isDirectory());

  args("fsck", "--full", "--strict");
  const actualIndex = join(root, ".git", "index");
  await copyFile(actualIndex, index);
  await chmod(index, 0o600);
  assert.equal(git(root, home, ["write-tree"], { index }).toString().trim(), treeId);
  assert.equal(sha256(await readFile(actualIndex)), receipt.index_sha256);
}

test("CLI publishes authentic root Git data and verifies it after relocation and removal of the first copy", async () => {
  const destination = await privateChild("output");
  const home = await privateChild("git-home");
  const receipt = readReport(await startCli(cliArgs("materialize", destination)).result);
  assert.deepEqual(Object.keys(receipt).sort(), [
    "schema_version", "scope", "directory", "manifest_hash", "source_receipt_hash",
    "source_inventory_sha256", "root_commit", "root_tree", "shallow_boundary", "index_sha256",
    "object_count", "object_inventory_sha256", "historical_snapshot", "unmaterialized_gitlinks",
    "unresolved_lake_checkout_count", "unresolved_gitlink_checkout_count", "compiler_artifacts",
    "offline_qualification", "execution_admitted",
  ].sort());
  assert.equal(receipt.schema_version, "spawn.slop-cash.root-git-checkout.v1");
  assert.equal(receipt.scope, "root_only");
  assert.equal(receipt.manifest_hash, sourceInput.manifest.manifest_hash);
  assert.equal(receipt.source_receipt_hash, sourceInput.manifest.source.receipt.receipt_hash);
  assert.equal(receipt.source_inventory_sha256, sourceInput.verifiedSource.source.files_manifest_sha256);
  assert.equal(receipt.root_commit, commitId);
  assert.equal(receipt.root_tree, treeId);
  assert.equal(receipt.shallow_boundary, commitId);
  assert.deepEqual(receipt.historical_snapshot, {
    state: "historical_snapshot_missing", required_commit: historicalId, required_tree: historicalTree,
    policy_path: "scripts/arklib-upstream.json",
    policy_sha256: "c4d0a19d672bcc505726dc1fcef83d0b2b17d8004f41dc42a7fc7be7e2a72044",
  });
  assert.equal(receipt.compiler_artifacts, "not_prepared");
  assert.equal(receipt.execution_admitted, false);
  assert.equal(receipt.offline_qualification, "required");
  assert.equal(receipt.unresolved_lake_checkout_count, 20);
  assert.equal(receipt.unresolved_gitlink_checkout_count, 4);
  assert.deepEqual(receipt.unmaterialized_gitlinks, [{ path: gitlink, commit: "0d13b4211cd6aa76111b8d7b5c9aeb9097cb6e7b" }]);

  await inspectNativeGit(receipt.directory, receipt, home, join(home, "first.index"));
  const relocated = join(base, "relocated");
  await copyPrivateTree(receipt.directory, relocated);
  for (const path of ["lean-toolchain", ".git/index", ".git/objects/" + commitId.slice(0, 2) + "/" + commitId.slice(2)]) {
    const original = await lstat(join(receipt.directory, path), { bigint: true });
    const copy = await lstat(join(relocated, path), { bigint: true });
    assert(original.dev !== copy.dev || original.ino !== copy.ino, "Relocation must copy independent inodes: " + path);
    assert.equal(copy.nlink, 1n);
  }
  await removePrivateTree(destination);
  await assert.rejects(lstat(receipt.directory), { code: "ENOENT" });
  await inspectNativeGit(relocated, receipt, home, join(home, "relocated.index"));
  const report = readReport(await startCli(cliArgs("verify", relocated)).result);
  assert.deepEqual(report, { ...receipt, directory: relocated });

  await proveCorruptionsDetected(relocated);
});

async function replaceBytes(path, bytes, mode = 0o400) {
  await chmod(path, 0o600);
  await writeFile(path, bytes);
  await chmod(path, mode);
}

async function proveCorruptionsDetected(checkoutRoot) {
  const verify = () => verifyRootGitCheckout({ ...sourceInput, checkoutRoot });
  const gitDirectory = join(checkoutRoot, ".git");
  const index = join(gitDirectory, "index");
  const originalIndex = await readFile(index);
  const substituted = Buffer.from(originalIndex);
  substituted.writeUInt32BE(0o100755, 12 + 24);
  createHash("sha1").update(substituted.subarray(0, -20)).digest().copy(substituted, substituted.length - 20);
  assert(!substituted.equals(originalIndex));
  await replaceBytes(index, substituted);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_METADATA" });
  await replaceBytes(index, originalIndex);

  const shallow = join(gitDirectory, "shallow");
  await replaceBytes(shallow, Buffer.from(originalParent + "\n"));
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_METADATA" });
  await replaceBytes(shallow, Buffer.from(commitId + "\n"));

  const config = join(gitDirectory, "config");
  const originalConfig = await readFile(config);
  await replaceBytes(config, Buffer.from("[core]\n\tworktree = /tmp\n"));
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_METADATA" });
  await replaceBytes(config, originalConfig);

  const objects = join(gitDirectory, "objects");
  const objectInfo = join(objects, "info");
  await chmod(objects, 0o700);
  await mkdir(objectInfo, { mode: 0o700 });
  await writeFile(join(objectInfo, "alternates"), "/tmp/object-store\n");
  await chmod(objects, 0o500);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_LAYOUT" });
  await chmod(objects, 0o700);
  await rm(objectInfo, { recursive: true });
  await chmod(objects, 0o500);

  const commitGroup = join(objects, commitId.slice(0, 2));
  const commitObject = join(commitGroup, commitId.slice(2));
  const movedObject = join(base, "removed.commit");
  await chmod(commitGroup, 0o700);
  await rename(commitObject, movedObject);
  await chmod(commitGroup, 0o500);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_LAYOUT" });
  await chmod(commitGroup, 0o700);
  await rename(movedObject, commitObject);
  await chmod(commitGroup, 0o500);

  const treeObject = join(objects, treeId.slice(0, 2), treeId.slice(2));
  const treeOriginal = await readFile(treeObject);
  await replaceBytes(treeObject, Buffer.concat([treeOriginal, Buffer.from([0])]));
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_OBJECT" });
  await replaceBytes(treeObject, treeOriginal);

  const toolchain = join(checkoutRoot, "lean-toolchain");
  const originalToolchain = await readFile(toolchain);
  const changedToolchain = Buffer.from(originalToolchain);
  changedToolchain[0] ^= 1;
  await replaceBytes(toolchain, changedToolchain);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_WORKTREE" });
  await replaceBytes(toolchain, originalToolchain, 0o500);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_FILE" });
  await chmod(toolchain, 0o400);

  const link = join(checkoutRoot, "CLAUDE.md");
  await chmod(checkoutRoot, 0o700);
  await rm(link);
  await symlink("/tmp", link);
  await chmod(checkoutRoot, 0o500);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_SYMLINK" });
  await chmod(checkoutRoot, 0o700);
  await rm(link);
  await symlink("AGENTS.md", link);
  await mkdir(join(checkoutRoot, ".GIT"));
  await chmod(checkoutRoot, 0o500);
  await assert.rejects(verify(), { code: "SLOP_CASH_ROOT_GIT_LAYOUT" });
}

test("rejects forged source and manifest, incorrect commit, raised limits, unknown history input and unsafe ancestry", async () => {
  const destinationParent = await privateChild("rejections");
  const bound = { ...sourceInput, destinationParent };
  const manifest = structuredClone(sourceInput.manifest);
  manifest.job_id = "other-job";
  manifest.manifest_hash = await runnerHash(runnerManifestBody(manifest));
  const wrongCommit = Buffer.from(sourceInput.rootCommitBytes);
  wrongCommit[wrongCommit.length - 1] ^= 1;
  const linked = join(base, "linked-parent");
  await symlink(destinationParent, linked);

  for (const [patch, code] of [
    [{ verifiedSource: { ...sourceInput.verifiedSource } }, "SLOP_CASH_SOURCE_UNVERIFIED"],
    [{ manifest }, "SLOP_CASH_SOURCE_MANIFEST_HASH"],
    [{ rootCommitBytes: wrongCommit }, "SLOP_CASH_ROOT_GIT_COMMIT_ID"],
    [{ limits: { commit_bytes: 1 } }, "SLOP_CASH_ROOT_GIT_COMMIT_LIMIT"],
    [{ limits: { object_count: 1 } }, "SLOP_CASH_ROOT_GIT_OBJECT_LIMIT"],
    [{ limits: { index_bytes: 1 } }, "SLOP_CASH_ROOT_GIT_INDEX_LIMIT"],
    [{ limits: { path_depth: 1 } }, "SLOP_CASH_ROOT_GIT_WORKTREE_LIMIT"],
    [{ limits: { object_count: ROOT_GIT_CHECKOUT_LIMITS.object_count + 1 } }, "SLOP_CASH_ROOT_GIT_LIMIT_INVALID"],
    [{ destinationParent: linked }, "SLOP_CASH_SOURCE_DESTINATION_INVALID"],
  ]) {
    await assert.rejects(materializeRootGitCheckout({ ...bound, ...patch }), { code });
    assert.deepEqual(await readdir(destinationParent), []);
  }
  await assert.rejects(materializeRootGitCheckout({ ...bound, history: { kind: "complete_history" } }));
  assert.deepEqual(await readdir(destinationParent), []);
});

test("CLI refuses an oversized raw commit and a symlink before creating a stage", async () => {
  const destination = await privateChild("input-limit");
  const oversized = join(state, "oversized.commit");
  const linked = join(state, "linked.commit");
  await writeFile(oversized, Buffer.alloc(ROOT_GIT_CHECKOUT_LIMITS.commit_bytes + 1));
  await symlink(commitPath, linked);
  for (const [input, code] of [[oversized, "SLOP_CASH_ROOT_GIT_INPUT_LIMIT"], [linked, "ELOOP"]]) {
    const result = await startCli(cliArgs("materialize", destination, input)).result;
    assert.deepEqual(result, { code: 1, signal: null, stdout: "", stderr: JSON.stringify({ error: code }) + "\n" });
    assert.deepEqual(await readdir(destination), []);
  }
});

async function activeFile(parent) {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const name = (await readdir(parent)).find((entry) => entry.startsWith(".slop-root-git-"));
    if (name) {
      const stage = join(parent, name);
      const path = join(stage, "source.stage", "lean-toolchain");
      try {
        if (((await lstat(path)).mode & 0o777) === 0o400) {
          assert.deepEqual(await readdir(stage), ["source.stage"]);
          return path;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    await setTimeout(10);
  }
  assert.fail("A private source.stage file was never observed during the write.");
}

test("readback rejects changed bytes in the actual unpublished stage and cleans it", async () => {
  const destinationParent = await privateChild("write-corruption");
  const pending = materializeRootGitCheckout({ ...sourceInput, destinationParent });
  const rejected = assert.rejects(pending, { code: "SLOP_CASH_ROOT_GIT_WORKTREE" });
  const path = await activeFile(destinationParent);
  const original = await readFile(path);
  original[0] ^= 1;
  await replaceBytes(path, original);
  await rejected;
  assert.deepEqual(await readdir(destinationParent), []);
});

test("SIGTERM during an actual CLI stage write removes the stage and emits no receipt", async () => {
  const destination = await privateChild("interruption");
  const sentinel = join(destination, "keep");
  await writeFile(sentinel, "preserved");
  const { child, result } = startCli(cliArgs("materialize", destination));
  try {
    await activeFile(destination);
    assert(child.kill("SIGTERM"));
    assert.deepEqual(await result, {
      code: 1, signal: null, stdout: "", stderr: '{"error":"SLOP_CASH_ROOT_GIT_INTERRUPTED"}\n',
    });
    assert.deepEqual(await readdir(destination), ["keep"]);
    assert.equal(await readFile(sentinel, "utf8"), "preserved");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await result;
  }
});

test("an interrupted writer leaves a substituted wrapper inode and its contents alone", async () => {
  const destinationParent = await privateChild("cleanup-ownership");
  const controller = new AbortController();
  const reason = new Error("interrupted after wrapper substitution");
  const pending = materializeRootGitCheckout({ ...sourceInput, destinationParent, signal: controller.signal });
  const rejected = assert.rejects(pending, (error) => error === reason);
  const path = await activeFile(destinationParent);
  const original = dirname(dirname(path));
  const moved = join(destinationParent, "moved-stage");
  await rename(original, moved);
  await mkdir(original, { mode: 0o700 });
  await writeFile(join(original, "keep"), "substitute");
  controller.abort(reason);
  await rejected;
  assert.deepEqual(await readdir(original), ["keep"]);
  assert.equal(await readFile(join(original, "keep"), "utf8"), "substitute");
  assert.deepEqual(await readdir(moved), ["source.stage"]);
});


test("a non-aborted writer rejects a substituted wrapper and preserves its contents", async () => {
  const destinationParent = await privateChild("publication-ownership");
  const pending = materializeRootGitCheckout({ ...sourceInput, destinationParent });
  const rejected = assert.rejects(pending, { code: "SLOP_CASH_SOURCE_DESTINATION_CHANGED" });
  const path = await activeFile(destinationParent);
  const original = dirname(dirname(path));
  const moved = join(destinationParent, "moved-stage");
  await rename(original, moved);
  await mkdir(original, { mode: 0o700 });
  await writeFile(join(original, "keep"), "substitute without abort");
  await rejected;
  assert.deepEqual(await readdir(original), ["keep"]);
  assert.equal(await readFile(join(original, "keep"), "utf8"), "substitute without abort");
  assert.deepEqual(await readdir(moved), ["source.stage"]);
});

test("elapsed planning limits reject before staging even when the timer has not fired", async (t) => {
  const destinationParent = await privateChild("elapsed-boundary");
  const timer = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timer.signal);
  for (const elapsed_ms of [0, 1]) {
    let clockReads = 0;
    t.mock.method(performance, "now", () => ++clockReads < 3 ? 0 : 2);
    await assert.rejects(materializeRootGitCheckout({ ...sourceInput, destinationParent, limits: { elapsed_ms } }),
      { code: "SLOP_CASH_ROOT_GIT_ELAPSED_LIMIT" });
    assert.equal(timer.signal.aborted, false);
    assert.deepEqual(await readdir(destinationParent), []);
  }
  await assert.rejects(verifyRootGitCheckout({ ...sourceInput, checkoutRoot: "/missing", limits: { elapsed_ms: 0 } }),
    { code: "SLOP_CASH_ROOT_GIT_ELAPSED_LIMIT" });
});
