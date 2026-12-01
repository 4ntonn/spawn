import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  readFile, writeFile, mkdtemp, mkdir, rm, chmod, symlink, lstat,
  readdir, readlink, realpath,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { createRepositoryAcquisitionService } from "../src/acquisition.ts";
import {
  REPOSITORY_SOURCE_PROFILE as PROFILE,
  acquisitionReceiptBody,
  canonicalRepositoryData as canonical,
} from "../src/contracts.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import {
  verifyPreparedSource, assertVerifiedPreparedSource,
  materializePreparedSource, materializeVerifiedSource, SOURCE_MATERIALIZATION_LIMITS,
} from "../src/source-materializer.ts";
import { fixture } from "./supervisor-fixture.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signal = new AbortController().signal;
const parents = [];
let manifest, source, verified, stateDirectory, manifestPath;

async function privateDirectory() {
  const path = await mkdtemp(join(await realpath(homedir()), "slop-materializer-test-"));
  await chmod(path, 0o700);
  parents.push(path);
  return path;
}

async function removePrivateTree(path) {
  const stat = await lstat(path);
  if (stat.isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await removePrivateTree(join(path, entry.name));
    }
  }
  await rm(path, { recursive: true, force: true });
}

before(async () => {
  assert(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH && process.env.SLOP_CASH_SOURCE_TREE_PATH,
    "Pinned real-source prerequisites are required: SLOP_CASH_SOURCE_ARCHIVE_PATH and SLOP_CASH_SOURCE_TREE_PATH. No synthetic checkout substitutes.");
  const archive = await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH);
  assert.equal(sha256(archive), "ce7b41f37ecb04e02b3f200ca96ef44541a87cb5259d3150ddec0090e6061057");
  const tree = JSON.parse(await readFile(process.env.SLOP_CASH_SOURCE_TREE_PATH, "utf8"));
  stateDirectory = await privateDirectory();
  const service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => ({ archive, tree, transport: "controlled_exact_archive" }),
  });
  try {
    ({ manifest } = await fixture());
    const request = { ...manifest.source.request, service_identity: service.identity };
    const receipt = await service.acquire(request, signal);
    manifest.source = { request, receipt };
    manifest.manifest_hash = await runnerHash(runnerManifestBody(manifest));
    source = {
      archive,
      files_manifest: await readFile(join(stateDirectory, receipt.source.files_manifest_sha256 + ".files.json")),
    };
    verified = verifyPreparedSource(manifest, source);
    manifestPath = join(stateDirectory, "materializer-manifest.json");
    await writeFile(manifestPath, canonical(manifest), { mode: 0o600 });
  } finally {
    service.close();
  }
});

after(async () => {
  for (const parent of parents) await removePrivateTree(parent);
});

async function rebound(mutator) {
  const copy = structuredClone(manifest);
  await mutator(copy);
  copy.source.receipt.receipt_hash = await runnerHash(acquisitionReceiptBody(copy.source.receipt));
  copy.manifest_hash = await runnerHash(runnerManifestBody(copy));
  return copy;
}

function throwsCode(action, code) {
  assert.throws(action, (error) => error.code === code);
}

async function rejectsCode(action, code) {
  await assert.rejects(action, (error) => error.code === code);
}

test("verifies the actual retained original and reconstructs every source directory plus the gitlink", () => {
  assertVerifiedPreparedSource(manifest, verified);
  assert.equal(verified.files.length, 10717);
  assert.equal(verified.directories.length, 593);
  assert.equal(verified.directories[0], "");
  assert.equal(verified.source.tree_count, 592);
  assert.equal(verified.source.source_bytes, 132648075);
  assert.equal(verified.source.files_manifest_sha256, "2ba720b6845cae5fb196669cc0183b6f7cb18b1e4da03fcb56d36bc2fc3c975e");
  assert.equal(verified.manifest_hash, manifest.manifest_hash);
  assert.equal(verified.receipt_hash, manifest.source.receipt.receipt_hash);
  assert.deepEqual(verified.unmaterialized_gitlinks, PROFILE.unmaterialized_gitlinks);
  assert(verified.directories.includes(PROFILE.unmaterialized_gitlinks[0].path));
  assert.equal(verified.execution_admitted, false);
  assert.equal(Buffer.from(verified.readFile("lean-toolchain")).toString(), PROFILE.toolchain.value + "\n");
});

test("keeps immutable identities and bounded defensive file copies after caller mutations", () => {
  const path = "lean-toolchain";
  const original = verified.readFile(path);
  verified.readFile(path).fill(0);
  assert.deepEqual(verified.readFile(path), original);
  const archiveByte = source.archive[0], inventoryByte = source.files_manifest[0];
  source.archive[0] ^= 0xff;
  source.files_manifest[0] ^= 0xff;
  try {
    assert.deepEqual(verified.readFile(path), original);
    assert.equal(verified.files.length, 10717);
    assert.throws(() => { verified.files[0].sha256 = "f".repeat(64); }, TypeError);
    assert.throws(() => { verified.directories.push("injected"); }, TypeError);
    assert.throws(() => { verified.source.source_bytes = 0; }, TypeError);
    assert.throws(() => { verified.readFile = () => new Uint8Array(); }, TypeError);
    throwsCode(() => verified.readFile("../escape"), "SLOP_CASH_SOURCE_FILE_NOT_FOUND");
    throwsCode(() => verified.readFile(".git/config"), "SLOP_CASH_SOURCE_FILE_NOT_FOUND");
  } finally {
    source.archive[0] = archiveByte;
    source.files_manifest[0] = inventoryByte;
  }
});

test("rejects forged verified views and rebinding a real view to another valid manifest", async () => {
  const forged = { ...verified };
  throwsCode(() => assertVerifiedPreparedSource(manifest, forged), "SLOP_CASH_SOURCE_UNVERIFIED");
  await rejectsCode(materializeVerifiedSource({ verifiedSource: forged, destinationParent: "/missing", signal }),
    "SLOP_CASH_SOURCE_UNVERIFIED");
  const changed = await rebound((value) => { value.job_id = "another-job"; });
  throwsCode(() => assertVerifiedPreparedSource(changed, verified), "SLOP_CASH_SOURCE_MANIFEST_HASH");
});

test("rejects archive and canonical inventory bytes that differ from the receipt", () => {
  const archive = Buffer.from(source.archive);
  archive[100] ^= 1;
  throwsCode(() => verifyPreparedSource(manifest, { ...source, archive }), "SLOP_CASH_SOURCE_ARCHIVE_HASH");
  const files_manifest = Buffer.from(source.files_manifest);
  files_manifest[100] ^= 1;
  throwsCode(() => verifyPreparedSource(manifest, { ...source, files_manifest }), "SLOP_CASH_SOURCE_INVENTORY_HASH");
});

test("checks manifest and receipt hashes before trusting any source facts", async () => {
  const changed = structuredClone(manifest);
  changed.job_id = "tampered";
  throwsCode(() => verifyPreparedSource(changed, source), "SLOP_CASH_SOURCE_MANIFEST_HASH");
  changed.job_id = manifest.job_id;
  changed.source.receipt.source.source_bytes--;
  changed.manifest_hash = await runnerHash(runnerManifestBody(changed));
  throwsCode(() => verifyPreparedSource(changed, source), "SLOP_CASH_SOURCE_RECEIPT_HASH");
  const reboundReceipt = await rebound((value) => { value.source.receipt.source.source_bytes--; });
  throwsCode(() => verifyPreparedSource(reboundReceipt, source), "SLOP_CASH_SOURCE_RECEIPT_MISMATCH");
});

test("rejects recomputed hashes around corrupt archives and forged Git identities", async () => {
  const archive = Buffer.from(source.archive);
  archive[archive.length - 1] ^= 1;
  const changed = await rebound((value) => { value.source.receipt.archive.sha256 = sha256(archive); });
  throwsCode(() => verifyPreparedSource(changed, { ...source, archive }), "SLOP_CASH_ARCHIVE_EXPANSION_OR_FORMAT");
  const files = JSON.parse(source.files_manifest.toString());
  files[0].git_blob_sha = "f".repeat(40);
  const files_manifest = Buffer.from(canonical(files));
  const changedInventory = await rebound((value) => { value.source.receipt.source.files_manifest_sha256 = sha256(files_manifest); });
  throwsCode(() => verifyPreparedSource(changedInventory, { ...source, files_manifest }), "SLOP_CASH_SOURCE_TREE_HASH");
});

test("rejects noncanonical inventories and unsafe paths even after receipt hashes are rebound", async () => {
  for (const [mutate, code] of [
    [(files) => JSON.stringify(files, null, 2), "SLOP_CASH_SOURCE_INVENTORY_CANONICAL"],
    [(files) => { files[0].path = "../outside"; return canonical(files); }, "SLOP_CASH_SOURCE_PATH"],
    [(files) => { files[0].path = ".git/config"; return canonical(files); }, "SLOP_CASH_SOURCE_PATH"],
    [(files) => { files[0].path = ".GIT/config"; return canonical(files); }, "SLOP_CASH_SOURCE_PATH"],
    [(files) => { files[0].mode = "160000"; return canonical(files); }, "SLOP_CASH_SOURCE_INVENTORY"],
    [(files) => { files.reverse(); return canonical(files); }, "SLOP_CASH_SOURCE_INVENTORY_ORDER"],
  ]) {
    const files_manifest = Buffer.from(mutate(JSON.parse(source.files_manifest.toString())));
    const changed = await rebound((value) => { value.source.receipt.source.files_manifest_sha256 = sha256(files_manifest); });
    throwsCode(() => verifyPreparedSource(changed, { ...source, files_manifest }), code);
  }
});

test("enforces immutable profile bounds before allocating archive or inventory copies", () => {
  throwsCode(() => verifyPreparedSource(manifest, { ...source,
    archive: new Uint8Array(PROFILE.acquisition_limits.compressed_bytes + 1) }),
  "SLOP_CASH_SOURCE_COMPRESSED_LIMIT");
  throwsCode(() => verifyPreparedSource(manifest, { ...source,
    files_manifest: new Uint8Array(PROFILE.acquisition_limits.metadata_bytes + 1) }),
  "SLOP_CASH_SOURCE_METADATA_LIMIT");
});

const exactLimits = () => ({
  compressed_bytes: source.archive.length,
  expanded_bytes: verified.archive.expanded_bytes,
  file_bytes: Math.max(...verified.files.map((file) => file.bytes)),
  metadata_bytes: source.files_manifest.length,
  source_bytes: verified.source.source_bytes,
  directories: verified.directories.length,
  members: verified.files.length + verified.directories.length,
});

async function inspectCopy(result) {
  const paths = new Set((await readdir(result.directory, { recursive: true })).map(String));
  const expected = new Set([...verified.files.map((file) => file.path), ...verified.directories.filter(Boolean)]);
  assert.deepEqual(paths, expected);
  assert(![...paths].some((path) => path.split("/").some((part) => part.toLowerCase() === ".git")));
  for (let offset = 0; offset < verified.files.length; offset += 48) {
    await Promise.all(verified.files.slice(offset, offset + 48).map(async (file) => {
      const path = join(result.directory, file.path);
      const stat = await lstat(path);
      assert.equal(stat.uid, process.getuid());
      assert.equal(stat.nlink, 1);
      if (file.mode === "120000") {
        assert(stat.isSymbolicLink());
        const target = await readlink(path);
        assert.equal(sha256(target), file.sha256);
        assert((await realpath(path)).startsWith(result.directory + "/"));
      } else {
        assert(stat.isFile());
        assert.equal(stat.mode & 0o777, file.mode === "100755" ? 0o500 : 0o400);
        const bytes = await readFile(path);
        assert.equal(bytes.length, file.bytes);
        assert.equal(sha256(bytes), file.sha256, file.path);
      }
    }));
  }
  for (const directory of verified.directories) {
    const stat = await lstat(join(result.directory, directory));
    assert(stat.isDirectory());
    assert.equal(stat.mode & 0o777, 0o500);
  }
  assert.deepEqual(await readdir(join(result.directory, PROFILE.unmaterialized_gitlinks[0].path)), []);
  assert.equal((await lstat(dirname(result.directory))).mode & 0o777, 0o500);
  assert.equal(result.execution_admitted, false);
  assert.equal(result.manifest_hash, manifest.manifest_hash);
  assert.equal(result.receipt_hash, manifest.source.receipt.receipt_hash);
  assert.equal(result.archive_sha256, sha256(source.archive));
  assert.equal(result.files_manifest_sha256, sha256(source.files_manifest));
  assert.equal(result.directory_count, 593);
}

test("publishes independent complete copies with exact hashes, modes, symlinks and empty gitlink placeholders", async () => {
  const destinationParent = await privateDirectory();
  const sentinel = join(destinationParent, "keep.txt");
  await writeFile(sentinel, "original", { mode: 0o400 });
  const first = await materializePreparedSource({ manifest, source, destinationParent, signal });
  const second = await materializeVerifiedSource({ verifiedSource: verified, destinationParent, signal, limits: exactLimits() });
  assert.notEqual(first.directory, second.directory);
  assertVerifiedPreparedSource(manifest, first.verified_source);
  await inspectCopy(first);
  await inspectCopy(second);
  for (let offset = 0; offset < verified.files.length; offset += 48) {
    await Promise.all(verified.files.slice(offset, offset + 48).map(async (file) => {
      const [left, right] = await Promise.all([
        lstat(join(first.directory, file.path)), lstat(join(second.directory, file.path)),
      ]);
      assert(left.dev !== right.dev || left.ino !== right.ino, file.path);
    }));
  }
  await chmod(join(first.directory, "lean-toolchain"), 0o600);
  await writeFile(join(first.directory, "lean-toolchain"), "caller mutation");
  assert.equal(await readFile(join(second.directory, "lean-toolchain"), "utf8"), PROFILE.toolchain.value + "\n");
  assert.equal(Buffer.from(verified.readFile("lean-toolchain")).toString(), PROFILE.toolchain.value + "\n");
  assert.equal(await readFile(sentinel, "utf8"), "original");
  assert.equal((await lstat(destinationParent)).mode & 0o777, 0o700);
});

test("rejects symlink, foreign, shared and unsafe inherited destination parents without changing them", async () => {
  const parent = await privateDirectory();
  const target = join(parent, "target");
  await mkdir(target, { mode: 0o700 });
  const linked = join(parent, "linked");
  await symlink(target, linked);
  await mkdir(join(target, "nested"), { mode: 0o700 });
  const foreignParent = (await lstat("/etc")).uid !== process.getuid() ? ["/etc"] : [];
  for (const path of [linked, join(linked, "nested"), join(parent, "missing"), parent + "/../bad", ...foreignParent]) {
    await rejectsCode(materializeVerifiedSource({ verifiedSource: verified, destinationParent: path, signal }),
      "SLOP_CASH_SOURCE_DESTINATION_INVALID");
  }
  for (const mode of [0o755, 0o750, 0o770, 0o777]) {
    await chmod(target, mode);
    await rejectsCode(materializeVerifiedSource({ verifiedSource: verified, destinationParent: target, signal }),
      "SLOP_CASH_SOURCE_DESTINATION_INVALID");
    assert.equal((await lstat(target)).mode & 0o777, mode);
  }
  await chmod(target, 0o777);
  await rejectsCode(materializeVerifiedSource({ verifiedSource: verified, destinationParent: join(target, "nested"), signal }),
    "SLOP_CASH_SOURCE_DESTINATION_INVALID");
  assert.deepEqual(await readdir(join(target, "nested")), []);
  await chmod(target, 0o700);
});

test("counts the root and gitlink placeholder at the exact directory limit", async () => {
  const destinationParent = await privateDirectory();
  await rejectsCode(materializeVerifiedSource({ verifiedSource: verified, destinationParent, signal,
    limits: { directories: verified.source.tree_count } }), "SLOP_CASH_SOURCE_DIRECTORY_LIMIT");
  assert.deepEqual(await readdir(destinationParent), []);
});

test("enforces every tighter limit and rejects attempts to raise profile ceilings", async () => {
  const destinationParent = await privateDirectory();
  const codes = {
    compressed_bytes: "SLOP_CASH_SOURCE_COMPRESSED_LIMIT",
    expanded_bytes: "SLOP_CASH_SOURCE_EXPANDED_LIMIT",
    metadata_bytes: "SLOP_CASH_SOURCE_METADATA_LIMIT",
    file_bytes: "SLOP_CASH_SOURCE_FILE_LIMIT",
    source_bytes: "SLOP_CASH_SOURCE_BYTES_LIMIT",
    directories: "SLOP_CASH_SOURCE_DIRECTORY_LIMIT",
    members: "SLOP_CASH_SOURCE_MEMBER_LIMIT",
  };
  for (const [key, value] of Object.entries(exactLimits())) {
    await rejectsCode(materializeVerifiedSource({ verifiedSource: verified, destinationParent, signal,
      limits: { [key]: value - 1 } }), codes[key]);
    await rejectsCode(materializeVerifiedSource({ verifiedSource: verified, destinationParent, signal,
      limits: { [key]: SOURCE_MATERIALIZATION_LIMITS[key] + 1 } }), "SLOP_CASH_SOURCE_LIMIT_INVALID");
  }
  for (const limits of [{ directories: -1 }, { directories: 0.5 }, { directories: NaN }, { unknown: 1 }]) {
    await rejectsCode(materializeVerifiedSource({ verifiedSource: verified, destinationParent, signal, limits }),
      "SLOP_CASH_SOURCE_LIMIT_INVALID");
  }
  assert.deepEqual(await readdir(destinationParent), []);
});

test("honors interruption before verification and before creating any destination", async () => {
  const destinationParent = await privateDirectory();
  const reason = new Error("cancelled before verification");
  await assert.rejects(materializePreparedSource({ manifest, get source() {
    throw new Error("source must not be inspected");
  }, destinationParent, signal: AbortSignal.abort(reason) }), (error) => error === reason);
  const controller = new AbortController();
  const pending = materializePreparedSource({ manifest, source, destinationParent, signal: controller.signal });
  queueMicrotask(() => controller.abort(reason));
  await assert.rejects(pending, (error) => error === reason);
  assert.deepEqual(await readdir(destinationParent), []);
});

test("observes cancellation queued during synchronous archive verification before filesystem work", async () => {
  const destinationParent = await privateDirectory();
  const controller = new AbortController();
  const reason = new Error("cancelled during verification");
  const timer = globalThis.setTimeout(() => controller.abort(reason), 40);
  try {
    await assert.rejects(materializePreparedSource({ manifest, source, destinationParent, signal: controller.signal }),
      (error) => error === reason);
    assert.deepEqual(await readdir(destinationParent), []);
  } finally {
    clearTimeout(timer);
  }
});

async function waitForPartialFile(parent) {
  for (let attempt = 0; attempt < 1200; attempt++) {
    const names = (await readdir(parent)).filter((name) => name.startsWith(".slop-source-"));
    if (names.length) {
      const path = join(parent, names[0], "source.stage", verified.files.find((file) => file.mode !== "120000").path);
      try {
        await lstat(path);
        return join(parent, names[0]);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    await setTimeout(10);
  }
  throw new Error("materializer never exposed an unfinished source.stage file");
}

test("removes only its private stage after cancellation during materialization", async () => {
  const destinationParent = await privateDirectory();
  const sentinel = join(destinationParent, "keep.txt");
  await writeFile(sentinel, "original", { mode: 0o400 });
  const controller = new AbortController();
  const reason = new Error("cancelled while copying");
  const pending = materializeVerifiedSource({ verifiedSource: verified, destinationParent, signal: controller.signal });
  const rejected = assert.rejects(pending, (error) => error === reason);
  await waitForPartialFile(destinationParent);
  controller.abort(reason);
  await rejected;
  assert.deepEqual(await readdir(destinationParent), ["keep.txt"]);
  assert.equal(await readFile(sentinel, "utf8"), "original");
});

test("rechecks destination ownership and permissions before publishing", async () => {
  const destinationParent = await privateDirectory();
  const pending = materializeVerifiedSource({ verifiedSource: verified, destinationParent, signal });
  const rejected = rejectsCode(pending, "SLOP_CASH_SOURCE_DESTINATION_INVALID");
  await waitForPartialFile(destinationParent);
  await chmod(destinationParent, 0o777);
  try {
    await rejected;
    assert.deepEqual(await readdir(destinationParent), []);
    assert.equal((await lstat(destinationParent)).mode & 0o777, 0o777);
  } finally {
    await chmod(destinationParent, 0o700);
  }
});

test("SIGKILL before publication leaves an identifiable private stage and no successful source result", async () => {
  const destinationParent = await privateDirectory();
  const child = spawn(process.execPath, [resolve("tests/materializer-crash-child.mjs")], {
    env: { ...process.env,
      SLOP_CASH_MATERIALIZER_MANIFEST_PATH: manifestPath,
      SLOP_CASH_MATERIALIZER_FILES_PATH: join(stateDirectory, verified.source.files_manifest_sha256 + ".files.json"),
      SLOP_CASH_MATERIALIZER_DESTINATION: destinationParent,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  try {
    const stage = await waitForPartialFile(destinationParent);
    assert(child.kill("SIGKILL"));
    assert.deepEqual(await exited, { code: null, signal: "SIGKILL" }, stderr);
    assert.equal(stdout, "");
    assert.equal((await lstat(stage)).mode & 0o777, 0o700);
    assert.deepEqual(await readdir(stage), ["source.stage"]);
    await assert.rejects(lstat(join(stage, "source")), (error) => error.code === "ENOENT");
    const paths = await readdir(join(stage, "source.stage"), { recursive: true });
    assert(paths.length > 0 && paths.length < verified.files.length + verified.directories.length - 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
});
