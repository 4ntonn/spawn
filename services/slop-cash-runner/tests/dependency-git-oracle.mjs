import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalRepositoryData as canonical, REPOSITORY_SOURCE_PROFILE as profile } from "../src/contracts.ts";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const rootCommitFile = fileURLToPath(new URL("./fixtures/proximityprize-a15abf5.commit", import.meta.url));
function git(directory, home, ...args) {
  const result = spawnSync("/usr/bin/git", ["-c", "protocol.allow=never", "-c", "core.hooksPath=/dev/null",
    "-c", "credential.helper=", "-c", "gc.auto=0", ...args], {
    cwd: directory, env: {
      PATH: "/usr/bin:/bin", HOME: home, LC_ALL: "C", GIT_ALLOW_PROTOCOL: "",
      GIT_PROTOCOL_FROM_USER: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0",
      GIT_TRACE2_EVENT: join(home, "native-git.jsonl")
    }, timeout: 120_000, maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, args.join(" ") + " in " + directory + " " + result.stderr);
  return result.stdout;
}
const records = (bytes) => bytes.toString("utf8").split("\0").filter(Boolean);
function trees(bytes) {
  return records(bytes).map((line) => {
    const tab = line.indexOf("\t");
    const [mode, type, oid] = line.slice(0, tab).split(" ");
    return { mode, type, oid, path: line.slice(tab + 1) };
  });
}
function moduleEdges(bytes, entries, parent) {
  const config = bytes.toString("utf8");
  const edges = [...config.matchAll(/^\[submodule "([^"]+)"\]\n\s*path = ([^\n]+)\n\s*url = ([^\n]+)$/gm)]
    .map(([, name, path, origin]) => ({
      kind: "gitlink", name, path, parent_path: parent,
      checkout_path: parent ? parent + "/" + path : path, origin, commit: entries.find((e) => e.path === path && e.mode === "160000")?.oid
    }));
  assert.equal(edges.length, entries.filter((e) => e.mode === "160000").length);
  for (const edge of edges) assert.match(edge.commit, /^[a-f0-9]{40}$/);
  return edges;
}
export async function inspectDependencyCheckout(receipt, fixture) {
  const { directory: root } = receipt;
  const lock = JSON.parse(await readFile(join(root, profile.lock.path)));
  assert.equal(hash(await readFile(join(root, profile.lock.path))), profile.lock.sha256);
  const lake = lock.packages.map((e) => ({
    kind: "lake", name: e.name, path: ".lake/packages/" + e.name.replace(/[«»]/g, ""),
    parent_path: "", checkout_path: ".lake/packages/" + e.name.replace(/[«»]/g, ""), origin: e.url, commit: e.rev
  }));
  assert.equal(lake.length, 20);
  const readbacks = new Map(receipt.repositories.map((node) => [node.checkout_path, node]));
  const rootFiles = new Map(JSON.parse(await readFile(fixture.filesPath)).map((f) => [f.path, f]));
  const queue = [{ checkout_path: "", origin: "https://github.com/" + profile.repository.repository, commit: profile.repository.commit }, ...lake];
  const status = new Map();
  for (const edge of queue) {
    const isRoot = edge.checkout_path === "";
    const dir = join(root, edge.checkout_path), native = (...args) => git(dir, fixture.base, ...args);
    const node = readbacks.get(edge.checkout_path);
    if (!isRoot) for (const [field, value] of Object.entries(edge)) assert.equal(node[field], value, field);
    const tip = isRoot ? receipt.root_tree : node.tree;
    const original = await readFile(isRoot ? rootCommitFile : join(fixture.directory, "commit", edge.commit));
    assert.deepEqual(native("cat-file", "commit", "HEAD"), original);
    assert.equal(native("rev-parse", "HEAD").toString().trim(), edge.commit);
    assert.equal(native("rev-parse", "HEAD^{tree}").toString().trim(), tip);
    assert.equal(native("rev-parse", "--abbrev-ref", "HEAD").toString().trim(), "HEAD");
    assert.equal(native("rev-parse", "--is-shallow-repository").toString().trim(), "true");
    assert.equal(native("remote", "get-url", "origin").toString().trim(), edge.origin);
    const parents = original.toString().split("\n\n", 1)[0].split("\n").filter((s) => s.startsWith("parent ")).map((s) => s.slice(7));
    assert.deepEqual(isRoot ? receipt.root_original_parent_commits : node.original_parent_commits, parents);
    assert.deepEqual((await readFile(join(dir, ".git/shallow"), "utf8")).trim().split("\n"),
      isRoot ? [edge.commit, receipt.historical_snapshot.commit].sort() : [edge.commit]);
    assert.equal(hash(await readFile(join(dir, ".git/index"))), isRoot ? receipt.root_index_sha256 : node.index_sha256);
    assert.equal(hash(await readFile(join(dir, ".git/config"))), isRoot ? receipt.root_config_sha256 : node.config_sha256);
    const entries = trees(native("ls-tree", "-r", "-t", "-z", "HEAD"));
    const tracked = entries.filter((e) => e.type !== "tree");
    assert.deepEqual(records(native("ls-files", "--stage", "-z")), tracked.map((e) => e.mode + " " + e.oid + " 0\t" + e.path).sort((a, b) =>
      Buffer.compare(Buffer.from(a.split("\t")[1]), Buffer.from(b.split("\t")[1]))));
    const files = [];
    for (const entry of tracked.filter((e) => e.type === "blob")) {
      const path = join(dir, entry.path);
      const stat = await lstat(path);
      const bytes = entry.mode === "120000" ? await readlink(path, { encoding: "buffer" }) : await readFile(path);
      assert.equal(entry.mode === "120000" ? stat.isSymbolicLink() : stat.isFile(), true, path);
      if (entry.mode !== "120000") assert.equal(stat.mode & 0o777, entry.mode === "100755" ? 0o500 : 0o400);
      const sha256 = hash(bytes);
      assert.equal(sha256, isRoot ? rootFiles.get(entry.path).sha256 : hash(await readFile(join(fixture.directory, "blob", entry.oid))));
      files.push({ path: entry.path, mode: entry.mode, bytes: bytes.length, git_blob_sha: entry.oid, sha256 });
    }
    files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
    assert.equal(hash(canonical(files)), isRoot ? receipt.root_worktree_sha256 : node.worktree_sha256);
    const store = native("cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype) %(objectsize)").toString().trim().split("\n");
    assert.equal(store.length, isRoot ? receipt.root_object_count : node.object_count);
    const expectedIds = new Set([edge.commit, tip, ...entries.filter((e) => e.type !== "commit").map((e) => e.oid)]);
    if (isRoot) {
      assert.equal(native("rev-parse", receipt.historical_snapshot.ref).toString().trim(), "31ff7ddf9bc209ffaeab516359cd17f47d9bd6f1");
      assert.equal(native("rev-parse", receipt.historical_snapshot.ref + "^{tree}").toString().trim(), "8d61e09ba57e30a72ebf47a60d54b15a8bc1730c");
      for (const oid of [receipt.historical_snapshot.commit, receipt.historical_snapshot.tree, ...trees(native("ls-tree", "-rtz", receipt.historical_snapshot.ref)).map((e) => e.oid)]) expectedIds.add(oid);
    } else {
      const inventory = [];
      for (const record of store) {
        const [oid, type, size] = record.split(" ");
        const raw = await readFile(join(fixture.directory, type, oid));
        assert.equal(raw.length, Number(size));
        inventory.push({ oid, type, bytes: raw.length, sha256: hash(raw) });
      }
      assert.equal(hash(canonical(inventory.sort((a, b) => a.oid.localeCompare(b.oid)))), node.object_inventory_sha256);
    }
    assert.deepEqual(new Set(store.map((s) => s.split(" ")[0])), expectedIds);
    native("fsck", "--full", "--strict");
    if (entries.some((e) => e.mode === "160000")) {
      const children = moduleEdges(await readFile(join(dir, ".gitmodules")), entries, edge.checkout_path);
      for (const child of children) {
        assert.equal(native("config", "--get", "submodule." + child.name + ".url").toString().trim(), child.origin);
        assert.equal(native("config", "--get", "submodule." + child.name + ".active").toString().trim(), "true");
      }
      queue.push(...children);
      status.set(edge.checkout_path, children);
    }
  }
  assert.equal(queue.length, 25);
  assert.equal(readbacks.size, 24);
  assert.deepEqual([...status.keys()].sort(), ["", ".lake/packages/VCVio"]);
  for (const [parent, children] of status) {
    const dir = join(root, parent), lines = git(dir, fixture.base, "submodule", "status", "--recursive").toString().trimEnd().split("\n");
    assert.deepEqual(lines.map((line) => line.split(" ").slice(0, 3).join(" ")).sort(), children.map((child) => " " + child.commit + " " + child.path).sort());
    git(dir, fixture.base, "submodule", "update", "--init", "--recursive", "--quiet");
  }
  const events = (await readFile(join(fixture.base, "native-git.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.some((e) => e.event === "child_start" && e.argv?.some((a) => /^(?:clone|fetch|git-remote-https|ssh|git-upload-pack)$/.test(a))), false);
}
