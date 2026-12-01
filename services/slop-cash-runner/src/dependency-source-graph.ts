import { canonicalRepositoryData as canonical, REPOSITORY_SOURCE_PROFILE as PROFILE } from "./contracts.ts";
import { gitIndex } from "./git-checkout-files.ts";
import { openGitInput } from "./git-input-directory.ts";
import { gitId, objectHeader, sha256, type GitObjectIdentity, type GitObjectKind } from "./git-object.ts";
import { lockedLakePackages } from "./lake-lock.ts";
import { runnerAssert as assert } from "./runner-contracts.ts";
import type { SourceFileIdentity } from "./acquisition.ts";
import type { VerifiedPreparedSource } from "./source-materializer.ts";
import type { PreparationGuard } from "./source-stage.ts";

export const DEPENDENCY_CHECKOUT_LIMITS = Object.freeze({
  repositories: 24, lake_edges: 20, gitlink_edges: 4, repository_depth: 8,
  input_objects: 24_000, object_instances: 24_000, logical_entries: 32_000,
  object_bytes: 16 * 1024 * 1024, commit_bytes: 65_536, modules_bytes: 65_536,
  input_bytes: 256 * 1024 * 1024, instance_bytes: 256 * 1024 * 1024, worktree_bytes: 256 * 1024 * 1024,
  path_bytes: 4096, relative_path_bytes: 1024, component_bytes: 255, path_depth: 64,
  link_bytes: 4096, link_hops: 64, index_bytes: 8 * 1024 * 1024,
  physical_entries: 131_072, elapsed_ms: 900_000,
});
export type DependencyLimits = { -readonly [K in keyof typeof DEPENDENCY_CHECKOUT_LIMITS]: number };
const inventoryPin = "73399d8e545df834edc20dee07404dd2f8f17f97d0fa899acf1896ef01301d43";
const kinds = ["blob", "commit", "tree"] as const;
const decode = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const oidOrder = (a: { oid: string }, b: { oid: string }) => a.oid < b.oid ? -1 : a.oid > b.oid ? 1 : 0;
const originPattern = /^https:\/\/github\.com\/[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export async function holdDependencyObjects(directory: string, bounds: DependencyLimits, signal: PreparationGuard) {
  const input = await openGitInput(directory, signal, "dependency");
  try {
    await input.names(input.root, kinds);
    const folders = new Map<GitObjectKind, typeof input.root>();
    const objects = new Map<string, GitObjectIdentity>();
    let rawBytes = 0;
    for (const kind of kinds) folders.set(kind, await input.child(input.root, kind));
    async function read(type: GitObjectKind, oid: string, maximum = bounds.object_bytes) {
      signal.throwIfAborted();
      const prior = objects.get(oid);
      assert(!prior || prior.type === type, "SLOP_CASH_DEPENDENCY_OBJECT_TYPE");
      assert(prior || objects.size < bounds.input_objects, "SLOP_CASH_DEPENDENCY_OBJECT_LIMIT");
      const bytes = await input.read(folders.get(type)!, oid, Math.min(bounds.object_bytes, maximum,
        prior?.bytes ?? (bounds.input_bytes - rawBytes)));
      const hash = sha256(bytes);
      assert(gitId(type, bytes) === oid && (!prior || prior.sha256 === hash), "SLOP_CASH_DEPENDENCY_OBJECT_ID");
      if (!prior) {
        rawBytes += bytes.length;
        objects.set(oid, { type, oid, bytes: bytes.length, sha256: hash });
      }
      return bytes;
    }
    return {
      read, objects,
      async exactClosure() {
        for (const kind of kinds) {
          await input.names(folders.get(kind)!, [...objects.values()].filter((o) => o.type === kind).map((o) => o.oid));
        }
        const digest = sha256(canonical([...objects.values()].sort(oidOrder)));
        assert(digest === inventoryPin, "SLOP_CASH_DEPENDENCY_PROFILE");
        return digest;
      },
      finish: input.finish, close: input.close,
    };
  } catch (error) { await input.close(); throw error; }
}
export type DependencyObjects = Awaited<ReturnType<typeof holdDependencyObjects>>;

export interface DependencyEdge {
  kind: "lake" | "gitlink";
  name: string;
  path: string;
  parent_path: string;
  checkout_path: string;
  origin: string;
  commit: string;
}
type Entry = { path: string; mode: string; oid: string };
export interface DependencyNode {
  edge: DependencyEdge;
  tree: string;
  original_parents: string[];
  entries: Map<string, Entry>;
  files: SourceFileIdentity[];
  objects: Map<string, GitObjectIdentity>;
  source_configuration: SourceFileIdentity[];
  index: Buffer;
  modules: DependencyEdge[];
}
function checkPath(path: string, bounds: DependencyLimits, relative = true) {
  const parts = path.split("/");
  assert(Buffer.byteLength(path) <= (relative ? bounds.relative_path_bytes : bounds.path_bytes) &&
    parts.length <= bounds.path_depth && parts.every((part) => part && part !== ".." && part !== "." &&
      part.toLowerCase() !== ".git" && Buffer.byteLength(part) <= bounds.component_bytes &&
      !/[\\\u0000-\u001f\u007f]/.test(part)), "SLOP_CASH_DEPENDENCY_PATH");
}
export function gitlinkEdges(bytes: Uint8Array | undefined, links: readonly Entry[], parent: string, bounds: DependencyLimits) {
  const edges: DependencyEdge[] = [];
  const commits = new Map(links.map((e) => [e.path, e.oid]));
  const names = new Set<string>();
  if (bytes) {
    assert(bytes.length <= bounds.modules_bytes, "SLOP_CASH_DEPENDENCY_MODULES_LIMIT");
    const stanzas = decode(bytes).replace(/\n$/, "").split(/\n(?=\[submodule )/);
    for (const stanza of stanzas) {
      const match = /^\[submodule "([a-zA-Z0-9_./-]+)"\]\n[ \t]*path[ \t]*=[ \t]*([a-zA-Z0-9_./-]+)\n[ \t]*url[ \t]*=[ \t]*(\S+)$/.exec(stanza);
      assert(match && originPattern.test(match[3]), "SLOP_CASH_DEPENDENCY_MODULES");
      const [, name, path, origin] = match;
      checkPath(name, bounds);
      checkPath(path, bounds);
      const commit = commits.get(path);
      assert(commit && !names.has(name.toLowerCase()), "SLOP_CASH_DEPENDENCY_MODULES");
      names.add(name.toLowerCase());
      commits.delete(path);
      edges.push({ kind: "gitlink", name, path, parent_path: parent, checkout_path: parent ? parent + "/" + path : path, origin, commit });
    }
  }
  assert(commits.size === 0, "SLOP_CASH_DEPENDENCY_MODULES");
  return edges;
}

export function verifyDependencyLinks(entries: ReadonlyMap<string, Entry>, targets: ReadonlyMap<string, string>, bounds: DependencyLimits) {
  for (const [path, target] of targets) {
    assert(target && !target.startsWith("/") && !/[\\\u0000-\u001f\u007f]/.test(target), "SLOP_CASH_DEPENDENCY_LINK");
    const resolved = path.split("/").slice(0, -1);
    assert(Buffer.byteLength([...resolved, target].join("/")) <= bounds.link_bytes, "SLOP_CASH_DEPENDENCY_LINK");
    let todo = target.split("/"), hops = 1;
    while (todo.length) {
      const prefix = resolved.join("/");
      assert(!prefix || entries.get(prefix)?.mode === "40000", "SLOP_CASH_DEPENDENCY_LINK");
      const part = todo.shift()!;
      if (!part || part === ".") continue;
      if (part === "..") {
        assert(resolved.length, "SLOP_CASH_DEPENDENCY_LINK");
        resolved.pop();
        continue;
      }
      resolved.push(part);
      const current = resolved.join("/");
      const entry = entries.get(current);
      assert(entry && entry.mode !== "160000", "SLOP_CASH_DEPENDENCY_LINK");
      if (entry.mode === "120000") {
        assert(++hops <= bounds.link_hops, "SLOP_CASH_DEPENDENCY_LINK");
        resolved.pop();
        todo = [...targets.get(current)!.split("/"), ...todo];
        assert(Buffer.byteLength([...resolved, ...todo].join("/")) <= bounds.link_bytes, "SLOP_CASH_DEPENDENCY_LINK");
      }
    }
    assert(hops <= bounds.link_hops, "SLOP_CASH_DEPENDENCY_LINK");
  }
}

export async function deriveDependencyGraph(source: VerifiedPreparedSource, input: DependencyObjects,
  bounds: DependencyLimits, signal: PreparationGuard) {
  const packages = lockedLakePackages(source);
  const lake = packages.map((pkg): DependencyEdge => ({
    kind: "lake", name: pkg.name, parent_path: "", path: pkg.checkout_path,
    checkout_path: pkg.checkout_path, origin: pkg.url, commit: pkg.rev,
  }));
  const rootModules = gitlinkEdges(source.readFile(".gitmodules"), source.unmaterialized_gitlinks.map((e) =>
  ({ path: e.path, oid: e.commit, mode: "160000" })), "", bounds);
  const rootEntries = new Map<string, Entry>();
  for (const path of source.directories) rootEntries.set(path, { path, mode: "40000", oid: "" });
  for (const file of source.files) rootEntries.set(file.path, { path: file.path, mode: file.mode, oid: file.git_blob_sha });
  for (const link of source.unmaterialized_gitlinks) rootEntries.set(link.path, { path: link.path, mode: "160000", oid: link.commit });
  assert(![...rootEntries.keys()].some((path) => path.split("/")[0].toLowerCase() === ".lake"),
    "SLOP_CASH_DEPENDENCY_MOUNT");
  verifyDependencyLinks(rootEntries, new Map(source.files.filter((f) => f.mode === "120000").map((f) =>
    [f.path, decode(source.readFile(f.path))])), bounds);
  let totalEntries = 0, totalWorktree = 0, indexBytes = 0, instances = 0, instanceBytes = 0, gitlinks = rootModules.length;
  const nodes = new Map<string, DependencyNode>();
  async function visit(edge: DependencyEdge, ancestors: readonly string[]) {
    signal.throwIfAborted();
    checkPath(edge.checkout_path, bounds, false);
    assert(/^[0-9a-f]{40}$/.test(edge.commit) && originPattern.test(edge.origin) &&
      ancestors.length < bounds.repository_depth && !ancestors.includes(edge.commit) &&
      nodes.size < bounds.repositories && !nodes.has(edge.checkout_path.toLowerCase()), "SLOP_CASH_DEPENDENCY_MOUNT");
    const objects = new Map<string, GitObjectIdentity>();
    function include(oid: string) {
      const object = input.objects.get(oid)!;
      if (!objects.has(oid)) {
        instances++;
        instanceBytes += object.bytes + objectHeader(object.type, object.bytes).length;
        assert(instances <= bounds.object_instances && instanceBytes <= bounds.instance_bytes, "SLOP_CASH_DEPENDENCY_OBJECT_LIMIT");
        objects.set(oid, object);
      }
      return object;
    }
    const commit = await input.read("commit", edge.commit, bounds.commit_bytes);
    include(edge.commit);
    const split = commit.indexOf("\n\n");
    assert(split > 0, "SLOP_CASH_DEPENDENCY_COMMIT");
    const lines = decode(commit.subarray(0, split)).split("\n");
    const tip = /^tree ([0-9a-f]{40})$/.exec(lines[0]);
    assert(tip, "SLOP_CASH_DEPENDENCY_COMMIT");
    const parents = lines.filter((line) => line.startsWith("parent ")).map((line) => {
      assert(/^parent [0-9a-f]{40}$/.test(line), "SLOP_CASH_DEPENDENCY_COMMIT");
      return line.slice(7);
    });
    const entries = new Map<string, Entry>(), files: SourceFileIdentity[] = [], targets = new Map<string, string>();
    async function walk(oid: string, parent: string) {
      const body = await input.read("tree", oid);
      include(oid);
      const names = new Set<string>();
      let prior: Buffer | undefined;
      for (let offset = 0; offset < body.length;) {
        signal.throwIfAborted();
        const space = body.indexOf(32, offset), nul = body.indexOf(0, space + 1);
        assert(space > offset && nul > space + 1 && nul + 21 <= body.length, "SLOP_CASH_DEPENDENCY_TREE");
        const mode = decode(body.subarray(offset, space));
        const rawName = body.subarray(space + 1, nul), name = decode(rawName);
        const normalized = name.normalize("NFC").toLowerCase();
        assert(["40000", "100644", "100755", "120000", "160000"].includes(mode) &&
          !name.includes("/") && !names.has(normalized), "SLOP_CASH_DEPENDENCY_TREE");
        names.add(normalized);
        const ordered = mode === "40000" ? Buffer.concat([rawName, Buffer.from("/")]) : rawName;
        assert(!prior || Buffer.compare(prior, ordered) < 0, "SLOP_CASH_DEPENDENCY_TREE_ORDER");
        prior = ordered;
        const path = parent ? parent + "/" + name : name;
        checkPath(path, bounds);
        checkPath(edge.checkout_path + "/" + path, bounds, false);
        const child = body.subarray(nul + 1, nul + 21).toString("hex");
        offset = nul + 21;
        assert(++totalEntries <= bounds.logical_entries, "SLOP_CASH_DEPENDENCY_ENTRY_LIMIT");
        entries.set(path, { path, mode, oid: child });
        if (mode === "40000") await walk(child, path);
        else if (mode !== "160000") {
          const existing = input.objects.get(child);
          assert(!existing || existing.type === "blob", "SLOP_CASH_DEPENDENCY_OBJECT_TYPE");
          if (mode === "120000" || !existing) {
            const blob = await input.read("blob", child, mode === "120000" ? bounds.link_bytes : bounds.object_bytes);
            if (mode === "120000") {
              const target = decode(blob);
              targets.set(path, target);
            }
          }
          const identity = include(child);
          totalWorktree += identity.bytes;
          assert(totalWorktree <= bounds.worktree_bytes, "SLOP_CASH_DEPENDENCY_WORKTREE_LIMIT");
          files.push({ path, mode, git_blob_sha: child, sha256: identity.sha256, bytes: identity.bytes });
        }
      }
    }
    await walk(tip[1], "");
    verifyDependencyLinks(entries, targets, bounds);
    const tracked = [...entries.values()].filter((e) => e.mode !== "40000");
    const index = gitIndex(tracked, bounds.index_bytes - indexBytes);
    indexBytes += index.length;
    const dotModules = entries.get(".gitmodules");
    assert(!dotModules || dotModules.mode === "100644", "SLOP_CASH_DEPENDENCY_MODULES");
    const children = gitlinkEdges(dotModules && await input.read("blob", dotModules.oid, bounds.modules_bytes),
      tracked.filter((e) => e.mode === "160000"), edge.checkout_path, bounds);
    gitlinks += children.length;
    assert(gitlinks <= bounds.gitlink_edges, "SLOP_CASH_DEPENDENCY_EDGE_LIMIT");
    const pkg = edge.kind === "lake" ? packages.find((p) => p.name === edge.name)! : undefined;
    const configPaths = [...(dotModules ? [".gitmodules"] : []), ...(pkg ? [pkg.configFile, pkg.manifestFile] : [])];
    const configuration = configPaths.map((path) => {
      const file = files.find((f) => f.path === path);
      assert(file && ["100644", "100755"].includes(file.mode), "SLOP_CASH_DEPENDENCY_CONFIG");
      return file;
    });
    nodes.set(edge.checkout_path.toLowerCase(), {
      edge, tree: tip[1], original_parents: parents,
      entries, files, objects, source_configuration: configuration, index, modules: children
    });
    for (const child of children) await visit(child, [...ancestors, edge.commit]);
  }
  assert(lake.length <= bounds.lake_edges && rootModules.length <= bounds.gitlink_edges, "SLOP_CASH_DEPENDENCY_EDGE_LIMIT");
  for (const edge of [...lake, ...rootModules]) await visit(edge, []);
  assert(nodes.size === 24 && lake.length === PROFILE.lock.package_count && gitlinks === 4, "SLOP_CASH_DEPENDENCY_PROFILE");
  const inventory = await input.exactClosure();
  return { nodes: [...nodes.values()], rootModules, inventory, lakeEdges: lake.length, gitlinks };
}
