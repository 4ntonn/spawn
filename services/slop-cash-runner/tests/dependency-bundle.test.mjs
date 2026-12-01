import test from "node:test";
import assert from "node:assert/strict";
import {
  chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, rename, rm, stat,
  symlink, writeFile, rmdir,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { canonicalRepositoryData as canonical } from "../src/contracts.ts";
import { runnerHash, runnerManifestBody } from "../src/runner-contracts.ts";
import {
  DEPENDENCY_BUNDLE_LIMITS, assertVerifiedDependencyBundle,
  parseDependencyBundleManifest, snapshotDependencyBundle, verifyInstalledDependencyBundle,
} from "../src/dependency-bundle.ts";
import { fixture } from "./supervisor-fixture.mjs";

const signal = new AbortController().signal;
const digest = (value) => "sha256:" + createHash("sha256").update(value).digest("hex");
const bytes = (value) => Buffer.from(canonical(value));
async function removeOwnedTree(path) {
  const info = await lstat(path);
  if (info.isDirectory()) {
    await chmod(path, 0o700);
    for (const name of await readdir(path)) await removeOwnedTree(join(path, name));
    await rmdir(path);
  } else await rm(path);
}
async function setup(t) {
  const root = await mkdtemp(join(homedir(), ".slop-bundle-test-"));
  t.after(() => removeOwnedTree(root));
  const sourceRoot = join(root, "staged");
  const destinationParent = join(root, "bundles");
  await mkdir(sourceRoot, { mode: 0o700 });
  await mkdir(destinationParent, { mode: 0o700 });
  for (const path of ["rootfs", "rootfs/bin", "rootfs/usr", "rootfs/usr/bin", "checkout", "checkout/.git", "checkout/.lake", "checkout/.lake/packages"])
    await mkdir(join(sourceRoot, path), { mode: 0o755 });
  await writeFile(join(sourceRoot, "rootfs/usr/bin/tool"), "trusted fixture bytes\n", { mode: 0o755 });
  await symlink("../usr/bin/tool", join(sourceRoot, "rootfs/bin/tool"));
  await writeFile(join(sourceRoot, "checkout/Main.lean"), "fixture source\n", { mode: 0o644 });
  await writeFile(join(sourceRoot, "checkout/.git/HEAD"), "fixture metadata only\n", { mode: 0o644 });
  const { manifest } = await fixture();
  const specification = {
    source_commit: manifest.source.receipt.repository.commit,
    source_tree: manifest.source.receipt.repository.tree,
    source_inventory_sha256: manifest.source.receipt.source.files_manifest_sha256,
    image_digest: manifest.execution.image_digest,
    toolchain_hash: manifest.execution.toolchain_hash,
    platform: { os: "linux", architecture: "x86_64", abi: "glibc-2.39" },
    command: manifest.execution.command,
  };
  async function snapshot(overrides = {}) {
    return snapshotDependencyBundle({ sourceRoot, destinationParent, specification, signal, ...overrides });
  }
  async function inputs(snapshot) {
    const job = structuredClone(manifest);
    job.execution.dependency_manifest_hash = snapshot.manifest_hash;
    job.manifest_hash = await runnerHash(runnerManifestBody(job));
    return {
      manifest: job, bundleRoot: snapshot.bundle_root,
      manifestBytes: await readFile(snapshot.manifest_path), signal,
      expected: {
        dependency_manifest_hash: snapshot.manifest_hash,
        source_tree: specification.source_tree,
        source_inventory_sha256: specification.source_inventory_sha256,
        image_digest: specification.image_digest,
        toolchain_hash: specification.toolchain_hash,
        platform: specification.platform,
      },
    };
  }
  return { root, sourceRoot, destinationParent, specification, manifest, snapshot, inputs };
}
async function rejected(t, mutate, expression) {
  const f = await setup(t);
  const snapshot = await f.snapshot();
  const input = await f.inputs(snapshot);
  await mutate({ ...f, snapshot, input });
  await assert.rejects(verifyInstalledDependencyBundle(input), expression);
}
function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["src/dependency-bundle-cli.ts", ...args], {
      cwd: new URL("../", import.meta.url), stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (part) => { stdout += part; });
    child.stderr.on("data", (part) => { stderr += part; });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test("bundle snapshot hashes exact copied bytes and is deterministic across independent private copies", async (t) => {
  const f = await setup(t);
  const a = await f.snapshot();
  const b = await f.snapshot();
  assert.notEqual(a.directory, b.directory);
  assert.equal(a.manifest_hash, b.manifest_hash);
  assert.equal(a.manifest_hash, digest(await readFile(a.manifest_path)));
  assert.equal(a.execution_admitted, false);
  assert(Object.isFrozen(a.manifest.bindings.command));
  assert.deepEqual(a.manifest.entries.slice(0, 3).map((entry) => entry.path), ["", "checkout", "checkout/.git"]);
  assert.deepEqual(a.manifest.totals, { files: 3, directories: 9, symlinks: 1, bytes: 59 });
  assert.notEqual((await stat(join(a.bundle_root, "checkout/Main.lean"))).ino,
    (await stat(join(b.bundle_root, "checkout/Main.lean"))).ino);
  assert.notEqual((await stat(join(a.bundle_root, "checkout/Main.lean"))).ino,
    (await stat(join(f.sourceRoot, "checkout/Main.lean"))).ino);
  await writeFile(join(f.sourceRoot, "checkout/Main.lean"), "changed staged input\n");
  assert.equal(await readFile(join(a.bundle_root, "checkout/Main.lean"), "utf8"), "fixture source\n");
  assert.equal((await stat(a.bundle_root)).mode & 0o7777, 0o500);
  assert.equal((await stat(join(a.bundle_root, "checkout/Main.lean"))).mode & 0o7777, 0o400);
  assert.equal((await stat(join(a.bundle_root, "rootfs/usr/bin/tool"))).mode & 0o7777, 0o500);
});

test("bundle verifier requires approved digest and returns an opaque descriptor-backed content handle", async (t) => {
  const f = await setup(t);
  const snapshot = await f.snapshot();
  const input = await f.inputs(snapshot);
  const verified = await verifyInstalledDependencyBundle(input);
  t.after(() => verified.close());
  assertVerifiedDependencyBundle(input.manifest, verified);
  assert.equal(verified.execution_admitted, false);
  assert.equal(verified.manifest_hash, snapshot.manifest_hash);
  assert.equal(verified.bundle_root, snapshot.bundle_root);
  assert.match(verified.rootfs, /^\/proc\/self\/fd\/[0-9]+\/rootfs$/);
  assert.throws(() => assertVerifiedDependencyBundle(input.manifest, { ...verified }), /UNVERIFIED/);
  const checkout = await verified.openDirectory("checkout");
  try { assert.equal(await readFile(`/proc/self/fd/${checkout.fd}/Main.lean`, "utf8"), "fixture source\n"); }
  finally { await checkout.close(); }
  await verified.reverify(signal);
  await verified.close();
  assert.throws(() => assertVerifiedDependencyBundle(input.manifest, verified), /UNVERIFIED/);
  await assert.rejects(verified.reverify(signal), /CLOSED/);
  await assert.rejects(verified.openDirectory("checkout"), /CLOSED/);
});

test("bundle parser rejects alternate encodings, undeclared fields and incorrect totals", async (t) => {
  const f = await setup(t);
  const snapshot = await f.snapshot();
  const manifestBytes = await readFile(snapshot.manifest_path);
  assert.deepEqual(parseDependencyBundleManifest(manifestBytes), snapshot.manifest);
  assert.throws(() => parseDependencyBundleManifest(Buffer.concat([manifestBytes, Buffer.from("\n")])), /NONCANONICAL/);
  assert.throws(() => parseDependencyBundleManifest(Buffer.from([0xff])), /ENCODING/);
  assert.throws(() => parseDependencyBundleManifest(bytes({ ...snapshot.manifest, offline_complete: true })));
  const changed = structuredClone(snapshot.manifest);
  changed.totals.directories--;
  assert.throws(() => parseDependencyBundleManifest(bytes(changed)), /TOTALS/);
  changed.totals.directories++;
  changed.entries.reverse();
  assert.throws(() => parseDependencyBundleManifest(bytes(changed)), /ORDER/);
  assert.throws(() => parseDependencyBundleManifest(manifestBytes, { metadata_bytes: manifestBytes.length - 1 }), /METADATA_LIMIT/);
});

test("bundle binding rejects changed approval, source, image, toolchain, platform and command", async (t) => {
  for (const field of ["dependency_manifest_hash", "source_tree", "source_inventory_sha256", "image_digest", "toolchain_hash", "platform"]) {
    await t.test(field, (t) => rejected(t, async ({ input }) => {
      input.expected[field] = field === "platform" ? { ...input.expected.platform, abi: "other" } :
        typeof input.expected[field] === "string" ? input.expected[field].replace(/.$/, "b") : null;
    }, /BINDING/));
  }
  await t.test("command", (t) => rejected(t, async ({ input }) => {
    input.manifest.execution.command = ["/opt/runner/different"];
    input.manifest.manifest_hash = await runnerHash(runnerManifestBody(input.manifest));
  }, /BINDING/));
  await t.test("job hash", (t) => rejected(t, async ({ input }) => {
    input.manifest.job_id = "changed";
  }, /JOB_HASH/));
});

test("bundle verifier rejects corrupted bytes even when file size is unchanged", (t) => rejected(t, async ({ snapshot }) => {
  const path = join(snapshot.bundle_root, "checkout/Main.lean");
  await chmod(path, 0o600);
  await writeFile(path, "wrongxx source\n");
  await chmod(path, 0o400);
}, /CONTENT/));

test("bundle verifier rejects extra and missing entries", async (t) => {
  await t.test("extra", (t) => rejected(t, async ({ snapshot }) => {
    const path = join(snapshot.bundle_root, "checkout");
    await chmod(path, 0o700);
    await writeFile(join(path, "extra"), "unexpected", { mode: 0o400 });
    await chmod(path, 0o500);
  }, /CONTENT/));
  await t.test("missing", (t) => rejected(t, async ({ snapshot }) => {
    const path = join(snapshot.bundle_root, "checkout");
    await chmod(path, 0o700);
    await rm(join(path, "Main.lean"));
    await chmod(path, 0o500);
  }, /CONTENT/));
});

test("bundle verifier rejects file mode drift, directory mode drift and changed entry types", async (t) => {
  await t.test("file mode", (t) => rejected(t, ({ snapshot }) => chmod(join(snapshot.bundle_root, "checkout/Main.lean"), 0o500), /CONTENT/));
  await t.test("writable directory", (t) => rejected(t, ({ snapshot }) => chmod(join(snapshot.bundle_root, "checkout"), 0o700), /MODE/));
  await t.test("file replaced by directory", (t) => rejected(t, async ({ snapshot }) => {
    const directory = join(snapshot.bundle_root, "checkout");
    await chmod(directory, 0o700);
    await rm(join(directory, "Main.lean"));
    await mkdir(join(directory, "Main.lean"), { mode: 0o500 });
    await chmod(directory, 0o500);
  }, /CONTENT/));
});

test("snapshot rejects hardlinks without publishing a bundle", async (t) => {
  const f = await setup(t);
  await link(join(f.sourceRoot, "checkout/Main.lean"), join(f.sourceRoot, "checkout/hardlink"));
  await assert.rejects(f.snapshot(), /HARDLINK/);
  assert(!(await readdir(f.destinationParent)).some((name) => name.startsWith("slop-bundle-")));
});

test("snapshot rejects special files without blocking on a read", async (t) => {
  const f = await setup(t);
  execFileSync("mkfifo", ["--mode=600", join(f.sourceRoot, "checkout/fifo")]);
  await assert.rejects(f.snapshot(), /SPECIAL_FILE/);
});

test("bundle symlinks reject absolute targets, missing targets, cycles and crossing a mounted root", async (t) => {
  for (const [name, target] of [
    ["absolute", "/etc/passwd"], ["missing", "absent"], ["cycle", "unsafe"],
    ["other component", "../../checkout/Main.lean"], ["escape", "../../../outside"],
    ["interior empty component", "../usr//bin/"], ["double final slash", "../usr/bin//"],
    ["directory cycle", "unsafe/"], ["cross-root directory", "../../checkout/"],
  ]) {
    await t.test(name, async (t) => {
      const f = await setup(t);
      await symlink(target, join(f.sourceRoot, "rootfs/bin/unsafe"));
      await assert.rejects(f.snapshot(), /SYMLINK/);
    });
  }
});

test("bundle snapshots and reopens literal directory symlinks with a final slash", async (t) => {
  const f = await setup(t);
  const directory = "checkout/mldsa/src";
  const original = "checkout/examples/basic/mldsa_native/src";
  const originalTarget = "../../../mldsa/src/";
  await mkdir(join(f.sourceRoot, directory), { recursive: true });
  await mkdir(join(f.sourceRoot, "checkout/examples/basic/mldsa_native"), { recursive: true });
  const links = [
    [original, originalTarget, directory],
    ["checkout/alias", "examples/basic/mldsa_native/src/", directory],
    ["checkout/parent", "alias/./../", "checkout/mldsa"],
  ];
  for (const [path, target] of links) await symlink(target, join(f.sourceRoot, path));
  const snapshot = await f.snapshot();
  const input = await f.inputs(snapshot);
  const verified = await verifyInstalledDependencyBundle(input);
  t.after(() => verified.close());
  for (const [path, target, destination] of links) {
    assert.equal(snapshot.manifest.entries.find((entry) => entry.path === path)?.target, target);
    for (const root of [f.sourceRoot, verified.bundle_root]) {
      const link = join(root, path);
      assert.deepEqual(await readlink(link, { encoding: "buffer" }), Buffer.from(target));
      const followed = await stat(link);
      assert.ok(followed.isDirectory());
      assert.equal(followed.ino, (await stat(join(root, destination))).ino);
    }
  }
  await rm(join(f.sourceRoot, original));
  await symlink(originalTarget.slice(0, -1), join(f.sourceRoot, original));
  assert.notEqual((await f.snapshot()).manifest_hash, snapshot.manifest_hash);
  await verified.reverify(signal);
});

test("bundle requires a directory at each final slash, including through aliases", async (t) => {
  for (const target of ["../usr/bin/tool/", "tool/", "tool/./", "tool/../"]) {
    await t.test(target, async (t) => {
      const f = await setup(t);
      const link = join(f.sourceRoot, "rootfs/bin/invalid");
      await symlink(target, link);
      await assert.rejects(stat(link), { code: "ENOTDIR" });
      await assert.rejects(f.snapshot(), /SYMLINK/);
    });
  }
});

test("bundle symlink resolution follows directory aliases before dot-dot traversal", async (t) => {
  const f = await setup(t);
  await symlink("..", join(f.sourceRoot, "rootfs/bin/up"));
  await symlink("up/../../checkout/Main.lean", join(f.sourceRoot, "rootfs/bin/unsafe"));
  await assert.rejects(f.snapshot(), /SYMLINK/);
});

test("bundle parser rejects traversal, undeclared parents and duplicate entry paths", async (t) => {
  const f = await setup(t);
  const snapshot = await f.snapshot();
  for (const path of ["rootfs/../escape", "/rootfs/etc", "rootfs//etc", "rootfs/a\\b", "rootfs/\u0000", "rootfs/missing/child"]) {
    const copy = structuredClone(snapshot.manifest);
    copy.entries.find((entry) => entry.type === "file").path = path;
    copy.entries.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    assert.throws(() => parseDependencyBundleManifest(bytes(copy)));
  }
  const duplicate = structuredClone(snapshot.manifest);
  duplicate.entries.splice(1, 0, duplicate.entries[0]);
  assert.throws(() => parseDependencyBundleManifest(bytes(duplicate)), /ORDER/);
});

test("bundle limits cannot be raised and every tree dimension is bounded", async (t) => {
  const f = await setup(t);
  for (const limits of [
    { file_bytes: 1 }, { total_bytes: 2 }, { files: 0 }, { directories: 2 },
    { symlinks: 0 }, { entries: 3 }, { path_depth: 2 }, { path_bytes: 8 }, { metadata_bytes: 1 },
  ]) await assert.rejects(f.snapshot({ limits }), /LIMIT|PATH/);
  await assert.rejects(f.snapshot({ limits: { file_bytes: DEPENDENCY_BUNDLE_LIMITS.file_bytes + 1 } }), /LIMIT/);
  await assert.rejects(f.snapshot({ limits: { arbitrary: 1 } }), /LIMIT/);
});

test("an exhausted file count rejects before copying any file bytes", async (t) => {
  const f = await setup(t);
  await writeFile(join(f.sourceRoot, "checkout/.git/HEAD"), Buffer.alloc(4 * 1024 * 1024, 65));
  await assert.rejects(f.snapshot({ limits: { files: 0 } }), /LIMIT/);
  const names = await readdir(f.destinationParent);
  assert(names.length > 0 && names.every((name) => name.startsWith(".slop-bundle-stage-")));
  const copied = await readdir(f.destinationParent, { recursive: true, withFileTypes: true });
  assert.equal(copied.filter((entry) => entry.isFile()).length, 0);
});

test("bounded directory discovery refuses excess entries before copying their contents", async (t) => {
  const f = await setup(t);
  for (let i = 0; i < 64; i++)
    await writeFile(join(f.sourceRoot, "checkout", "extra-" + i), "fixture");
  await assert.rejects(f.snapshot({ limits: { entries: 16 } }), /LIMIT/);
  const names = await readdir(f.destinationParent);
  assert(names.length > 0 && names.every((name) => name.startsWith(".slop-bundle-stage-")));
  const copied = await readdir(f.destinationParent, { recursive: true, withFileTypes: true });
  assert.equal(copied.filter((entry) => entry.isFile()).length, 0);
});

test("streamed directory discovery preserves invalid UTF-8 filename rejection", async (t) => {
  const f = await setup(t);
  const path = Buffer.concat([Buffer.from(join(f.sourceRoot, "checkout") + "/"), Buffer.from([0xff])]);
  await writeFile(path, "fixture");
  try { await assert.rejects(f.snapshot(), /ENCODING/); }
  finally { await rm(path); }
  assert((await readdir(f.destinationParent)).every((name) => name.startsWith(".slop-bundle-stage-")));
});

test("snapshot rejects source roots and parents reached through symlink ancestors", async (t) => {
  const f = await setup(t);
  const alias = join(f.root, "alias");
  await symlink(f.sourceRoot, alias);
  await assert.rejects(f.snapshot({ sourceRoot: alias }), /ROOT/);
  const outerAlias = join(f.root, "parent-alias");
  await symlink(f.root, outerAlias);
  await assert.rejects(f.snapshot({ sourceRoot: join(outerAlias, "staged") }), /ROOT/);
  await assert.rejects(f.snapshot({ destinationParent: join(outerAlias, "bundles") }), /ROOT/);
  await chmod(f.destinationParent, 0o755);
  await assert.rejects(f.snapshot(), /ROOT/);
});

test("snapshot refuses overlapping source and destination trees", async (t) => {
  const f = await setup(t);
  await assert.rejects(f.snapshot({ destinationParent: f.sourceRoot }), /OVERLAP/);
  const inside = join(f.sourceRoot, "rootfs/private");
  await mkdir(inside, { mode: 0o700 });
  await assert.rejects(f.snapshot({ destinationParent: inside }), /OVERLAP/);
});

test("bundle reverify rejects original-path replacement and cannot rebind the branded handle", async (t) => {
  const f = await setup(t);
  const snapshot = await f.snapshot();
  const input = await f.inputs(snapshot);
  const verified = await verifyInstalledDependencyBundle(input);
  t.after(() => verified.close());
  const job = structuredClone(input.manifest);
  job.job_id = "different";
  job.manifest_hash = await runnerHash(runnerManifestBody(job));
  assert.throws(() => assertVerifiedDependencyBundle(job, verified), /UNVERIFIED/);
  await chmod(snapshot.directory, 0o700);
  await rename(snapshot.bundle_root, join(snapshot.directory, "original"));
  await mkdir(snapshot.bundle_root, { mode: 0o500 });
  await assert.rejects(verified.reverify(signal), /ROOT_CHANGED/);
  assert.equal(await readFile(join(verified.checkout, "Main.lean"), "utf8"), "fixture source\n");
});

test("bundle reverify detects same-inode byte mutation and openDirectory detects a replaced component", async (t) => {
  const f = await setup(t);
  const snapshot = await f.snapshot();
  const input = await f.inputs(snapshot);
  const verified = await verifyInstalledDependencyBundle(input);
  t.after(() => verified.close());
  const file = join(snapshot.bundle_root, "checkout/Main.lean");
  await chmod(file, 0o600);
  await writeFile(file, "wrongxx source\n");
  await chmod(file, 0o400);
  await assert.rejects(verified.reverify(signal), /CONTENT/);
  await chmod(snapshot.bundle_root, 0o700);
  await rename(join(snapshot.bundle_root, "checkout"), join(snapshot.bundle_root, "checkout-old"));
  await mkdir(join(snapshot.bundle_root, "checkout"), { mode: 0o500 });
  await assert.rejects(verified.openDirectory("checkout"), /ROOT_CHANGED/);
});

test("snapshot cancellation never reports an incomplete stage as a published result", async (t) => {
  const f = await setup(t);
  const aborted = new AbortController();
  aborted.abort(new Error("before snapshot"));
  await assert.rejects(f.snapshot({ signal: aborted.signal }), /before snapshot/);
  assert.deepEqual(await readdir(f.destinationParent), []);
  await writeFile(join(f.sourceRoot, "checkout/large"), Buffer.alloc(16 * 1024 * 1024, 0x37), { mode: 0o600 });
  const during = new AbortController();
  const copying = f.snapshot({ signal: during.signal });
  const stopped = (async () => {
    while ((await readdir(f.destinationParent)).length === 0) await delay(1);
    during.abort(new Error("during snapshot"));
  })();
  await assert.rejects(copying, /during snapshot/);
  await stopped;
  const retained = await readdir(f.destinationParent);
  assert(retained.length > 0);
  assert(retained.every((name) => name.startsWith(".slop-bundle-stage-")));
});

test("bundle CLI snapshots and verifies actual bytes and never admits execution", async (t) => {
  const f = await setup(t);
  const spec = join(f.root, "spec.json");
  await writeFile(spec, bytes(f.specification));
  const created = await runCli(["snapshot", spec, f.sourceRoot, f.destinationParent]);
  assert.equal(created.code, 0, created.stderr);
  const report = JSON.parse(created.stdout);
  assert.equal(report.execution_admitted, false);
  assert.equal(report.offline_qualification, "required");
  const input = await f.inputs(report);
  const jobPath = join(f.root, "job.json"), expectedPath = join(f.root, "expected.json");
  await writeFile(jobPath, bytes(input.manifest));
  await writeFile(expectedPath, bytes(input.expected));
  const checked = await runCli(["verify", jobPath, expectedPath, report.bundle_root, report.manifest_path]);
  assert.equal(checked.code, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).manifest_hash, report.manifest_hash);
  assert.equal(JSON.parse(checked.stdout).execution_admitted, false);
  await symlink(spec, join(f.root, "spec-link"));
  const linked = await runCli(["snapshot", join(f.root, "spec-link"), f.sourceRoot, f.destinationParent]);
  assert.equal(linked.code, 1);
  assert.equal(linked.stdout, "");
  assert.match(linked.stderr, /SLOP_CASH_BUNDLE_FAILED/);
  const usage = await runCli(["--help"]);
  assert.equal(usage.code, 0);
  assert.match(usage.stdout, /snapshot SPECIFICATION/);
});


test("killing a snapshot process leaves only an unpublished stage", async (t) => {
  const f = await setup(t);
  const large = await open(join(f.sourceRoot, "checkout/large"), "wx", 0o600);
  try { await large.truncate(64 * 1024 * 1024); }
  finally { await large.close(); }
  const spec = join(f.root, "spec.json");
  await writeFile(spec, bytes(f.specification));
  const child = spawn(process.execPath, ["src/dependency-bundle-cli.ts", "snapshot", spec, f.sourceRoot, f.destinationParent], {
    cwd: new URL("../", import.meta.url), stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.on("data", (part) => { stdout += part; });
  child.stderr.resume();
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  while ((await readdir(f.destinationParent)).length === 0 && child.exitCode === null && child.signalCode === null)
    await delay(1);
  assert.equal(child.kill("SIGKILL"), true);
  assert.deepEqual(await exited, { code: null, signal: "SIGKILL" });
  assert.equal(stdout, "");
  const retained = await readdir(f.destinationParent);
  assert(retained.length > 0);
  assert(retained.every((name) => name.startsWith(".slop-bundle-stage-")));
});
