import { type BigIntStats } from "node:fs";
import { lstat, open, readlink, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { SourceFileIdentity } from "./acquisition.ts";
import type { DependencyObjects } from "./dependency-source-graph.ts";
import { exactNames, looseObject, readObject, readRegular, sameFile, statOptions } from "./git-checkout-files.ts";
import { gitId, sha256, type GitObjectIdentity, type PreparedGitObject } from "./git-object.ts";
import { runnerAssert as assert } from "./runner-contracts.ts";
import type { VerifiedPreparedSource } from "./source-materializer.ts";
import {
  createStageDirectory, descriptorPath, directoryFlags, sealStageDirectory, writeStageFile,
  writeStageSymlink, type PreparationGuard, type StageDirectory
} from "./source-stage.ts";

type Body = PreparedGitObject["body"] | { readonly raw: GitObjectIdentity };
type Leaf =
  | { kind: "tracked"; file: SourceFileIdentity; body: Body }
  | { kind: "metadata"; bytes: Buffer }
  | { kind: "loose"; identity: GitObjectIdentity; body: Body };
export interface CheckoutDirectory {
  directories: Map<string, CheckoutDirectory>;
  files: Map<string, Leaf>;
  repository?: string;
}
export interface CheckoutBodies {
  source: VerifiedPreparedSource;
  dependencies?: DependencyObjects;
}
export interface RepositoryReadback {
  index_sha256: string;
  config_sha256: string;
  inventory: GitObjectIdentity[];
  files: SourceFileIdentity[];
}
export function emptyDirectory(): CheckoutDirectory { return { directories: new Map(), files: new Map() }; }
export function directoryAt(root: CheckoutDirectory, path: string) {
  let dir = root;
  for (const part of path.split("/").filter(Boolean)) {
    assert(!dir.files.has(part), "SLOP_CASH_DEPENDENCY_MOUNT");
    if (!dir.directories.has(part)) dir.directories.set(part, emptyDirectory());
    dir = dir.directories.get(part)!;
  }
  return dir;
}
export function addLeaf(root: CheckoutDirectory, path: string, leaf: Leaf) {
  const split = path.lastIndexOf("/");
  const dir = split < 0 ? root : directoryAt(root, path.slice(0, split));
  const name = path.slice(split + 1);
  assert(!dir.files.has(name) && !dir.directories.has(name), "SLOP_CASH_DEPENDENCY_MOUNT");
  dir.files.set(name, leaf);
}
export function installGit(root: CheckoutDirectory, metadata: ReadonlyMap<string, Buffer>,
  objects: Iterable<{ identity: GitObjectIdentity; body: Body }>, history?: { ref: string; commit: string }) {
  const git = directoryAt(root, ".git");
  for (const [name, bytes] of metadata) addLeaf(git, name, { kind: "metadata", bytes });
  directoryAt(git, "refs");
  if (history) addLeaf(git, history.ref, { kind: "metadata", bytes: Buffer.from(history.commit + "\n") });
  for (const { identity, body } of objects) {
    addLeaf(git, "objects/" + identity.oid.slice(0, 2) + "/" + identity.oid.slice(2), { kind: "loose", identity, body });
  }
}
async function bodyBytes(body: Body, sources: CheckoutBodies) {
  if ("bytes" in body) return body.bytes;
  if ("sourcePath" in body) return sources.source.readFile(body.sourcePath);
  return sources.dependencies!.read(body.raw.type, body.raw.oid, body.raw.bytes);
}
export async function writeCheckout(dir: StageDirectory, layout: CheckoutDirectory, sources: CheckoutBodies, guard: PreparationGuard) {
  for (const [name, leaf] of layout.files) {
    guard.throwIfAborted();
    if (leaf.kind === "metadata") await writeStageFile(dir, name, leaf.bytes);
    else {
      const bytes = await bodyBytes(leaf.body, sources);
      if (leaf.kind === "loose") await writeStageFile(dir, name, looseObject(leaf.identity, bytes));
      else if (leaf.file.mode === "120000") await writeStageSymlink(dir, name, new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      else await writeStageFile(dir, name, bytes, leaf.file.mode === "100755" ? 0o500 : 0o400);
    }
  }
  for (const [name, branch] of layout.directories) {
    guard.throwIfAborted();
    const child = await createStageDirectory(dir, name);
    try { await writeCheckout(child, branch, sources, guard); }
    finally { await child.handle.close(); }
  }
  await sealStageDirectory(dir);
}
export function physicalEntryCount(dir: CheckoutDirectory): number {
  let count = 1 + dir.files.size;
  for (const child of dir.directories.values()) count += physicalEntryCount(child);
  return count;
}
export async function readCheckout(handle: FileHandle, layout: CheckoutDirectory, signal: PreparationGuard) {
  const results = new Map<string, RepositoryReadback>();
  const stamps = new WeakMap<CheckoutDirectory | Leaf, BigIntStats>();
  async function visit(handle: FileHandle, branch: CheckoutDirectory, repo: RepositoryReadback) {
    const before = await exactNames(handle, [...branch.files.keys(), ...branch.directories.keys()], signal);
    stamps.set(branch, before);
    for (const [name, leaf] of branch.files) {
      signal.throwIfAborted();
      const path = join(descriptorPath(handle), name);
      const stat = await lstat(path, statOptions);
      if (leaf.kind === "metadata") {
        const bytes = await readRegular(path, 0o400, leaf.bytes.length, signal);
        assert(bytes.equals(leaf.bytes), "SLOP_CASH_ROOT_GIT_METADATA");
        if (name === "index") repo.index_sha256 = sha256(bytes);
        if (name === "config") repo.config_sha256 = sha256(bytes);
      } else if (leaf.kind === "loose") {
        repo.inventory.push(await readObject(path, leaf.identity, signal));
      } else {
        const file = leaf.file;
        let bytes: Buffer;
        if (file.mode === "120000") {
          assert(stat.isSymbolicLink() && stat.nlink === 1n && stat.uid === BigInt(process.getuid!()) &&
            stat.size === BigInt(file.bytes), "SLOP_CASH_ROOT_GIT_SYMLINK");
          bytes = await readlink(path, { encoding: "buffer" });
        } else bytes = await readRegular(path, file.mode === "100755" ? 0o500 : 0o400, file.bytes, signal);
        const hash = sha256(bytes), oid = gitId("blob", bytes);
        assert(bytes.length === file.bytes && hash === file.sha256 && oid === file.git_blob_sha, "SLOP_CASH_ROOT_GIT_WORKTREE");
        repo.files.push({ path: file.path, mode: file.mode, bytes: bytes.length, sha256: hash, git_blob_sha: oid });
      }
      assert(sameFile(stat, await lstat(path, statOptions)), "SLOP_CASH_ROOT_GIT_LAYOUT");
      stamps.set(leaf, stat);
    }
    for (const [name, child] of branch.directories) {
      signal.throwIfAborted();
      const path = join(descriptorPath(handle), name);
      const next = await open(path, directoryFlags);
      try {
        await visit(next, child, child.repository === undefined ? repo : start(child.repository));
        assert(sameFile(stamps.get(child)!, await lstat(path, statOptions)), "SLOP_CASH_ROOT_GIT_LAYOUT");
      } finally { await next.close(); }
    }
    assert(sameFile(before, await handle.stat(statOptions)), "SLOP_CASH_ROOT_GIT_LAYOUT");
  }
  function start(path: string): RepositoryReadback {
    const result: RepositoryReadback = { index_sha256: "", config_sha256: "", inventory: [], files: [] };
    results.set(path, result);
    return result;
  }
  await visit(handle, layout, start(""));
  for (const repo of results.values()) {
    repo.inventory.sort((a, b) => a.oid < b.oid ? -1 : a.oid > b.oid ? 1 : 0);
    repo.files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  }
  async function recheck(handle: FileHandle, branch: CheckoutDirectory) {
    for (const [name, leaf] of branch.files) {
      signal.throwIfAborted();
      assert(sameFile(stamps.get(leaf)!, await lstat(join(descriptorPath(handle), name), statOptions)), "SLOP_CASH_ROOT_GIT_LAYOUT");
    }
    for (const [name, child] of branch.directories) {
      signal.throwIfAborted();
      const path = join(descriptorPath(handle), name);
      const next = await open(path, directoryFlags);
      try { await recheck(next, child); }
      finally { await next.close(); }
      assert(sameFile(stamps.get(child)!, await lstat(path, statOptions)), "SLOP_CASH_ROOT_GIT_LAYOUT");
    }
    assert(sameFile(stamps.get(branch)!, await handle.stat(statOptions)), "SLOP_CASH_ROOT_GIT_LAYOUT");
  }
  return { results, recheck: () => recheck(handle, layout) };
}
