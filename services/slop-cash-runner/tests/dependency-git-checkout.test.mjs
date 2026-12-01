import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { dependencyFixture } from "./dependency-checkout-fixture.mjs";
import { inspectDependencyCheckout } from "./dependency-git-oracle.mjs";
import {
  DEPENDENCY_CHECKOUT_LIMITS, materializeDependencyGitCheckout, verifyDependencyGitCheckout,
  verifyHistoricalGitCheckout, verifyRootGitCheckout
} from "../src/root-git-checkout.ts";
import { gitlinkEdges, verifyDependencyLinks } from "../src/dependency-source-graph.ts";
import { verifyPreparedSource } from "../src/source-materializer.ts";

const cli = fileURLToPath(new URL("../src/root-git-checkout-cli.ts", import.meta.url));
const commit = fileURLToPath(new URL("./fixtures/proximityprize-a15abf5.commit", import.meta.url));
let fixture, input;
function command(operation, destination) {
  const args = [cli, operation, fixture.manifestPath, fixture.archivePath, fixture.filesPath,
    commit, fixture.history, fixture.directory, destination];
  return JSON.parse(execFileSync(process.execPath, args, { timeout: 950_000, maxBuffer: 1024 * 1024 }));
}
function remove(path) {
  execFileSync("/usr/bin/chmod", ["-R", "u+w", "--", path]);
  execFileSync("/usr/bin/rm", ["-rf", "--", path]);
}
async function onFileRead(path, action, operation) {
  const handle = await open(path, "r");
  const expected = await handle.stat({ bigint: true });
  const prototype = Object.getPrototypeOf(handle);
  const original = prototype.read;
  await handle.close();
  let observed = false;
  prototype.read = async function(...args) {
    const value = await original.apply(this, args);
    const current = await this.stat({ bigint: true });
    if (!observed && expected.dev === current.dev && expected.ino === current.ino) {
      observed = true;
      await action();
    }
    return value;
  };
  try {
    await operation();
    assert.equal(observed, true);
  } finally { prototype.read = original; }
}
async function abortOnFileRead(path, operation) {
  const controller = new AbortController();
  await onFileRead(path, () => controller.abort(), () =>
    assert.rejects(operation(controller.signal), (error) => error === controller.signal.reason));
}
before(async () => {
  fixture = await dependencyFixture();
  const manifest = JSON.parse(await readFile(fixture.manifestPath));
  input = {
    manifest, rootCommitBytes: await readFile(commit), signal: new AbortController().signal,
    verifiedSource: verifyPreparedSource(manifest, { archive: await readFile(fixture.archivePath), files_manifest: await readFile(fixture.filesPath) }),
    historicalInputDirectory: fixture.history, dependencyObjectsDirectory: fixture.directory,
  };
});
after(() => { if (fixture) remove(fixture.base); });

test("module and symlink parsers reject ambiguous or escaping fixture records", () => {
  const gitlink = { path: "child", mode: "160000", oid: "1".repeat(40) };
  const stanza = '[submodule "child"]\n\tpath = child\n\turl = https://github.com/owner/child.git\n';
  const parse = (text) => gitlinkEdges(Buffer.from(text), [gitlink], "", DEPENDENCY_CHECKOUT_LIMITS);
  assert.equal(parse(stanza)[0].origin, "https://github.com/owner/child.git");
  for (const value of [stanza + stanza, stanza + "update = command", stanza.replace("child.git", "child.git?x"),
  stanza.replace("https://github.com", "file:///tmp"), stanza.replace("path = child", "path = ../child")])
    assert.throws(() => parse(value));
  const files = new Map([["a", { mode: "120000" }], ["b", { mode: "120000" }], ["dir", { mode: "40000" }],
  ["dir/up", { mode: "120000" }], ["leaf", { mode: "100644" }], ["child", gitlink]]);
  const resolve = (pairs) => verifyDependencyLinks(files, new Map(pairs), DEPENDENCY_CHECKOUT_LIMITS);
  resolve([["a", "dir/up/leaf"], ["dir/up", ".."]]);
  for (const targets of [[["a", "b"], ["b", "a"]], [["a", "dir/up/../leaf"], ["dir/up", ".."]],
  [["a", "child"]], [["a", "leaf/.."]], [["a", ".git/config"]], [["a", "/leaf"]]]) {
    assert.throws(() => resolve(targets), { code: "SLOP_CASH_DEPENDENCY_LINK" });
  }
});

test("refuses supplied authority, invalid limits, interrupted reads and raw-object substitution before publication", async (t) => {
  const attempt = (extra) => materializeDependencyGitCheckout({ ...input, destinationParent: fixture.destination, ...extra });
  for (const field of ["graph", "origins", "receipt", "execution_admitted"]) await assert.rejects(attempt({ [field]: {} }));
  for (const [name, max] of Object.entries(DEPENDENCY_CHECKOUT_LIMITS)) {
    await assert.rejects(attempt({ dependencyLimits: { [name]: max + 1 } }), { code: "SLOP_CASH_DEPENDENCY_LIMIT_INVALID" });
  }
  for (const name of ["elapsed_ms", "repositories", "input_objects", "input_bytes", "object_instances", "logical_entries",
    "object_bytes", "worktree_bytes", "path_depth", "lake_edges", "link_bytes", "index_bytes"]) {
    await t.test("lower " + name, () => assert.rejects(attempt({ dependencyLimits: { [name]: 0 } })));
  }
  await assert.rejects(attempt({ signal: AbortSignal.timeout(30) }), { name: "TimeoutError" });
  const raw = join(fixture.directory, "commit", "a1ac8925bde72472724e978d7aa9b94bef3149d9");
  await abortOnFileRead(raw, (signal) => attempt({ signal }));
  const stash = join(fixture.base, "real.raw");
  await rename(raw, stash);
  try {
    await assert.rejects(attempt({}), { code: "ENOENT" });
    await symlink(stash, raw);
    await assert.rejects(attempt({}), { code: "ELOOP" });
    await rm(raw);
    const bytes = await readFile(stash);
    bytes[0] ^= 1;
    await writeFile(raw, bytes);
    await assert.rejects(attempt({}), { code: "SLOP_CASH_DEPENDENCY_OBJECT_ID" });
  } finally { await rm(raw, { force: true }); await rename(stash, raw); }
  await writeFile(join(fixture.directory, "unexpected"), "extra");
  try { await assert.rejects(attempt({}), { code: "SLOP_CASH_DEPENDENCY_INPUT_LAYOUT" }); }
  finally { await rm(join(fixture.directory, "unexpected")); }
  assert.deepEqual(await readdir(fixture.destination), []);
});

test("complete CLI publication survives native Git, independent relocation and mutation checks", async (t) => {
  const saved = command("materialize-dependencies", fixture.destination);
  assert.equal(saved.schema_version, "spawn.slop-cash.dependency-git-checkout.v1");
  assert.equal(saved.execution_admitted, false);
  assert.equal(saved.settlement_eligible, false);
  assert.equal(saved.billing_authority, null);
  assert.equal(saved.offline_qualification, "required");
  assert.equal(saved.compiler_artifacts, "not_prepared");
  assert.equal(saved.dependency_object_inventory_sha256, "73399d8e545df834edc20dee07404dd2f8f17f97d0fa899acf1896ef01301d43");
  assert.equal(saved.lake_checkout_count, 20);
  assert.equal(saved.gitlink_checkout_count, 4);
  await inspectDependencyCheckout(saved, fixture);
  const moved = join(fixture.base, "copied-checkout");
  const oldObjects = fixture.directory, oldHistory = fixture.history;
  fixture.directory = join(fixture.base, "copied-objects");
  fixture.history = join(fixture.base, "copied-history");
  for (const [from, to] of [[saved.directory, moved], [oldObjects, fixture.directory], [oldHistory, fixture.history]]) {
    execFileSync("/usr/bin/cp", ["-a", "--", from, to]);
    assert.notEqual((await lstat(from)).ino, (await lstat(to)).ino);
    remove(from === saved.directory ? dirname(from) : from);
  }
  input.historicalInputDirectory = fixture.history;
  input.dependencyObjectsDirectory = fixture.directory;
  await inspectDependencyCheckout({ ...saved, directory: moved }, fixture);
  assert.deepEqual(command("verify-dependencies", moved), { ...saved, directory: moved });
  const { dependencyObjectsDirectory, historicalInputDirectory, ...legacy } = input;
  await assert.rejects(verifyRootGitCheckout({ ...legacy, checkoutRoot: moved }), { code: "SLOP_CASH_ROOT_GIT_LAYOUT" });
  await assert.rejects(verifyHistoricalGitCheckout({ ...legacy, historicalInputDirectory, checkoutRoot: moved }), { code: "SLOP_CASH_ROOT_GIT_LAYOUT" });
  const reopen = () => verifyDependencyGitCheckout({ ...input, checkoutRoot: moved });
  await abortOnFileRead(join(moved, "lean-toolchain"), (signal) =>
    verifyDependencyGitCheckout({ ...input, checkoutRoot: moved, signal }));
  await t.test("holds original historical input through installed readback", async () => {
    const policyManifest = join(fixture.history, "manifest.json");
    const stash = join(fixture.base, "held-manifest");
    try {
      await onFileRead(join(moved, "lean-toolchain"), async () => {
        await rename(policyManifest, stash);
        await writeFile(policyManifest, await readFile(stash), { mode: 0o600 });
      }, () => assert.rejects(reopen(), { code: "SLOP_CASH_HISTORY_INPUT_CHANGED" }));
    } finally {
      if (await lstat(stash).catch(() => undefined)) {
        await rm(policyManifest, { force: true });
        await rename(stash, policyManifest);
      }
    }
  });
  const vcvio = join(moved, ".lake/packages/VCVio");
  const submodule = join(vcvio, "third_party/mldsa-native");
  const loose = join(submodule, ".git/objects/db/65535319d9750d75d34c6d170677415f9d2c46");
  const gitLinks = execFileSync("/usr/bin/git", ["-C", submodule, "ls-tree", "-rz", "HEAD"],
    { env: { PATH: "/usr/bin:/bin", HOME: fixture.base, GIT_ALLOW_PROTOCOL: "", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  const linkName = gitLinks.toString().split("\0").find((line) => line.startsWith("120000 ")).split("\t")[1];
  for (const [label, path, change, code] of [
    ["missing nested checkout", submodule, "remove", "SLOP_CASH_ROOT_GIT_LAYOUT"],
    ["foreign Git metadata", join(vcvio, ".git/hooks"), "add", "SLOP_CASH_ROOT_GIT_LAYOUT"],
    ["corrupt original object", loose, "bytes", "SLOP_CASH_ROOT_GIT_OBJECT"],
    ["altered literal origin", join(vcvio, ".git/config"), "bytes", "SLOP_CASH_ROOT_GIT_METADATA"],
    ["substituted symlink", join(submodule, linkName), "link", "SLOP_CASH_ROOT_GIT_WORKTREE"],
  ]) await t.test(label, async () => {
    const parent = dirname(path), stash = join(fixture.base, "stashed-entry");
    await chmod(parent, 0o700);
    if (change === "remove") await chmod(path, 0o700);
    if (change !== "add") await rename(path, stash);
    if (change === "bytes") {
      const bytes = await readFile(stash);
      const offset = path.endsWith("/config") ? bytes.indexOf("https://github.com/") + 8 : 0;
      bytes[offset] ^= 1;
      await writeFile(path, bytes, { mode: 0o400 });
    }
    if (change === "add") await mkdir(path, { mode: 0o500 });
    if (change === "link") await symlink("x".repeat(Buffer.byteLength(await readlink(stash))), path);
    await chmod(parent, 0o500);
    try { await assert.rejects(reopen(), { code }); }
    finally {
      await chmod(parent, 0o700);
      if (change !== "remove") await rm(path, { recursive: true, force: true });
      if (change !== "add") await rename(stash, path);
      if (change === "remove") await chmod(path, 0o500);
      await chmod(parent, 0o500);
    }
  });
});

test("aborts the actual staged write, Git store, sealed readback and reopen", async (t) => {
  const destination = join(fixture.base, "interruptions");
  await mkdir(destination, { mode: 0o700 });
  const sentinel = join(destination, "keep");
  await writeFile(sentinel, "preserved");
  for (const phase of ["worktree", "git", "readback"]) await t.test(phase, async () => {
    const control = new AbortController();
    const pending = materializeDependencyGitCheckout({ ...input, destinationParent: destination, signal: control.signal });
    const rejection = assert.rejects(pending, (error) => error === control.signal.reason);
    try {
      const until = Date.now() + 850_000;
      while (Date.now() < until) {
        const wrapper = (await readdir(destination)).find((name) => name.startsWith(".slop-dependency-git-"));
        if (wrapper) {
          const root = join(destination, wrapper, "source.stage");
          const probe = phase === "worktree" ? join(root, "lean-toolchain") : phase === "git" ? join(root, ".git/objects") : root;
          const stat = await lstat(probe).catch((e) => { if (e.code !== "ENOENT") throw e; });
          if (stat && (phase !== "readback" || (stat.mode & 0o777) === 0o500)) break;
        }
        await setTimeout(15);
      }
      assert.ok(Date.now() < until, "observed private " + phase);
    } finally { control.abort(); await rejection; }
    assert.deepEqual(await readdir(destination), ["keep"]);
  });
  assert.equal(await readFile(sentinel, "utf8"), "preserved");
});
