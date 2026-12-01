import { createHash, randomUUID } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { constants } from "node:fs";
import {
  mkdir,
  open,
  readFile,
  chmod,
  lstat,
  link,
  unlink,
} from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  REPOSITORY_SOURCE_PROFILE as PROFILE,
  RepositoryAcquisitionError,
  acquisitionAssert as assert,
  canonicalRepositoryData as canonical,
  parseAcquisitionRequest,
  parseAcquisitionReceipt,
  acquisitionReceiptBody,
  type RepositoryAcquisitionRequest,
  type RepositoryAcquisitionReceipt,
  type RepositoryAcquisitionObservation,
  type AcquisitionServiceIdentity,
} from "./contracts.ts";

const limits = PROFILE.acquisition_limits;
const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
const digest = (value: unknown) => "sha256:" + sha256(canonical(value));
const gitHash = (kind: "blob" | "tree", bytes: Uint8Array) =>
  createHash("sha1")
    .update(kind + " " + bytes.byteLength + "\0")
    .update(bytes)
    .digest("hex");
const utf8 = (bytes: Uint8Array) => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new RepositoryAcquisitionError("SLOP_CASH_ARCHIVE_ENCODING");
  }
};
type GitEntry = {
  path: string;
  mode: "040000" | "100644" | "100755" | "120000" | "160000";
  type: "tree" | "blob" | "commit";
  sha: string;
  size?: number;
};
export interface SourceFileIdentity {
  path: string;
  mode: string;
  git_blob_sha: string;
  sha256: string;
  bytes: number;
}
export interface AcquisitionSource {
  tree: unknown;
  archive: Uint8Array;
  transport: "github_public_archive" | "controlled_exact_archive";
}
export interface VerifiedRepositoryArchive {
  archive: RepositoryAcquisitionReceipt["archive"];
  source: Omit<RepositoryAcquisitionReceipt["source"], "retained">;
  files: SourceFileIdentity[];
  toolchain: RepositoryAcquisitionReceipt["toolchain"];
  command_inventory: RepositoryAcquisitionReceipt["command_inventory"];
  dependencies: RepositoryAcquisitionReceipt["dependencies"];
  unmaterialized_gitlinks: RepositoryAcquisitionReceipt["unmaterialized_gitlinks"];
}
function path(value: unknown): string {
  assert(
    typeof value === "string" &&
      value.length > 0 &&
      Buffer.byteLength(value) <= 1024 &&
      !/[\\\u0000-\u001f\u007f]/.test(value) &&
      !value.startsWith("/") &&
      value
        .split("/")
        .every(
          (part) =>
            part !== "" &&
            part !== "." &&
            part !== ".." &&
            part.toLowerCase() !== ".git",
        ),
    "SLOP_CASH_ARCHIVE_PATH",
  );
  return value;
}
function inventory(raw: unknown): Map<string, GitEntry> {
  assert(
    raw !== null && typeof raw === "object" && !Array.isArray(raw),
    "SLOP_CASH_SOURCE_TREE_INVALID",
  );
  const tree = raw as { sha?: unknown; truncated?: unknown; tree?: unknown };
  assert(
    tree.sha === PROFILE.repository.tree &&
      tree.truncated === false &&
      Array.isArray(tree.tree) &&
      tree.tree.length > 0 &&
      tree.tree.length <= limits.members,
    "SLOP_CASH_SOURCE_TREE_INVALID",
  );
  const entries = new Map<string, GitEntry>();
  for (const candidate of tree.tree) {
    assert(
      candidate && typeof candidate === "object" && !Array.isArray(candidate),
      "SLOP_CASH_SOURCE_TREE_INVALID",
    );
    const value = candidate as GitEntry,
      name = path(value.path);
    assert(
      !entries.has(name) &&
        typeof value.sha === "string" &&
        /^[a-f0-9]{40}$/.test(value.sha) &&
        value.sha.length === 40,
      "SLOP_CASH_SOURCE_TREE_INVALID",
    );
    assert(
      (value.type === "tree" && value.mode === "040000") ||
        (value.type === "commit" && value.mode === "160000") ||
        (value.type === "blob" &&
          ["100644", "100755", "120000"].includes(value.mode)),
      "SLOP_CASH_SOURCE_TREE_INVALID",
    );
    if (value.type === "blob")
      assert(
        Number.isSafeInteger(value.size) &&
          value.size! >= 0 &&
          value.size! <= limits.file_bytes,
        "SLOP_CASH_SOURCE_FILE_LIMIT",
      );
    entries.set(name, {
      path: name,
      mode: value.mode,
      type: value.type,
      sha: value.sha,
      ...(value.type === "blob" ? { size: value.size } : {}),
    });
  }
  const children = new Map<string, GitEntry[]>();
  for (const entry of entries.values()) {
    const slash = entry.path.lastIndexOf("/"),
      parent = slash < 0 ? "" : entry.path.slice(0, slash);
    assert(
      parent === "" || entries.get(parent)?.type === "tree",
      "SLOP_CASH_SOURCE_TREE_INVALID",
    );
    const list = children.get(parent) ?? [];
    list.push(entry);
    children.set(parent, list);
  }
  const directories = [
    "",
    ...[...entries.values()]
      .filter((entry) => entry.type === "tree")
      .map((entry) => entry.path),
  ];
  for (const directory of directories) {
    const list = (children.get(directory) ?? []).sort((a, b) =>
      Buffer.compare(
        Buffer.from(a.path.split("/").at(-1)! + (a.type === "tree" ? "/" : "")),
        Buffer.from(b.path.split("/").at(-1)! + (b.type === "tree" ? "/" : "")),
      ),
    );
    const bytes = Buffer.concat(
      list.flatMap((entry) => [
        Buffer.from(
          (entry.mode === "040000" ? "40000" : entry.mode) +
            " " +
            entry.path.split("/").at(-1)! +
            "\0",
        ),
        Buffer.from(entry.sha, "hex"),
      ]),
    );
    assert(
      gitHash("tree", bytes) ===
        (directory ? entries.get(directory)!.sha : PROFILE.repository.tree),
      "SLOP_CASH_SOURCE_TREE_HASH",
    );
  }
  const gitlinks = [...entries.values()]
    .filter((entry) => entry.type === "commit")
    .map((entry) => ({ path: entry.path, commit: entry.sha }));
  assert(
    canonical(gitlinks) === canonical(PROFILE.unmaterialized_gitlinks),
    "SLOP_CASH_SOURCE_SUBMODULE_UNAUTHORIZED",
  );
  return entries;
}
function tarString(field: Uint8Array): string {
  const end = field.indexOf(0);
  if (end >= 0)
    assert(
      field.subarray(end).every((value) => value === 0),
      "SLOP_CASH_ARCHIVE_HEADER",
    );
  return utf8(end < 0 ? field : field.subarray(0, end));
}
function octal(field: Uint8Array): number {
  const text = utf8(field)
    .replace(/[\0 ]+$/g, "")
    .replace(/^ +/, "");
  assert(/^[0-7]{1,12}$/.test(text), "SLOP_CASH_ARCHIVE_HEADER");
  const value = Number.parseInt(text, 8);
  assert(Number.isSafeInteger(value), "SLOP_CASH_ARCHIVE_HEADER");
  return value;
}
function validatePax(bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    assert(space > offset && space - offset <= 6, "SLOP_CASH_ARCHIVE_PAX");
    const length = Number(utf8(bytes.subarray(offset, space)));
    assert(
      Number.isSafeInteger(length) &&
        length > space - offset + 2 &&
        offset + length <= bytes.length &&
        bytes[offset + length - 1] === 10,
      "SLOP_CASH_ARCHIVE_PAX",
    );
    assert(
      utf8(bytes.subarray(space + 1, offset + length - 1)) ===
        "comment=" + PROFILE.repository.commit,
      "SLOP_CASH_ARCHIVE_PAX",
    );
    offset += length;
  }
}
function safeSymlink(
  name: string,
  target: string,
  entries: Map<string, GitEntry>,
): void {
  assert(
    target.length > 0 &&
      !target.startsWith("/") &&
      !/[\\\u0000-\u001f\u007f]/.test(target),
    "SLOP_CASH_ARCHIVE_SYMLINK",
  );
  const parts = name.split("/");
  parts.pop();
  for (const item of target.split("/")) {
    assert(item !== "" && item !== ".", "SLOP_CASH_ARCHIVE_SYMLINK");
    if (item === "..") {
      assert(parts.length > 0, "SLOP_CASH_ARCHIVE_SYMLINK");
      parts.pop();
    } else parts.push(item);
  }
  const destination = entries.get(parts.join("/"));
  assert(
    destination?.type === "blob" && destination.mode !== "120000",
    "SLOP_CASH_ARCHIVE_SYMLINK",
  );
}

/** Validates the entire archive in memory under acquisition bounds. It does not
 * extract files, follow symlinks, fetch submodules, run commands, or grant work. */
export function verifyRepositoryArchive(
  source: AcquisitionSource,
): VerifiedRepositoryArchive {
  assert(
    source.archive instanceof Uint8Array &&
      source.archive.byteLength > 0 &&
      source.archive.byteLength <= limits.compressed_bytes,
    "SLOP_CASH_ARCHIVE_COMPRESSED_LIMIT",
  );
  assert(
    source.transport === "github_public_archive" ||
      source.transport === "controlled_exact_archive",
    "SLOP_CASH_ACQUISITION_INVALID",
  );
  assert(
    Buffer.byteLength(JSON.stringify(source.tree)) <= limits.metadata_bytes,
    "SLOP_CASH_SOURCE_METADATA_LIMIT",
  );
  const entries = inventory(source.tree);
  let tar: Buffer;
  try {
    tar = gunzipSync(source.archive, {
      maxOutputLength: limits.expanded_bytes,
    });
  } catch {
    throw new RepositoryAcquisitionError(
      "SLOP_CASH_ARCHIVE_EXPANSION_OR_FORMAT",
    );
  }
  assert(tar.length % 512 === 0, "SLOP_CASH_ARCHIVE_TRUNCATED");
  const root =
    "SlopDotCash-proximityprize-" + PROFILE.repository.commit.slice(0, 7);
  const seen = new Set<string>(),
    files: SourceFileIdentity[] = [],
    keyFiles = new Map<string, Buffer>();
  const keys = new Set<string>([
    PROFILE.toolchain.path,
    PROFILE.lock.path,
    ...PROFILE.command_inventory.map((command) => command.path),
  ]);
  let offset = 0,
    members = 0,
    terminated = false;
  while (offset < tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((value) => value === 0)) {
      assert(
        offset + 1024 <= tar.length &&
          tar.subarray(offset).every((value) => value === 0),
        "SLOP_CASH_ARCHIVE_TRAILING_DATA",
      );
      terminated = true;
      break;
    }
    assert(++members <= limits.members + 1, "SLOP_CASH_ARCHIVE_MEMBER_LIMIT");
    const checksum = octal(header.subarray(148, 156));
    assert(
      header.reduce(
        (sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte),
        0,
      ) === checksum,
      "SLOP_CASH_ARCHIVE_CHECKSUM",
    );
    assert(
      utf8(header.subarray(257, 262)) === "ustar",
      "SLOP_CASH_ARCHIVE_HEADER",
    );
    const size = octal(header.subarray(124, 136)),
      mode = octal(header.subarray(100, 108));
    assert(
      size <= limits.file_bytes && !(mode & 0o7000),
      "SLOP_CASH_SOURCE_FILE_LIMIT",
    );
    const type = String.fromCharCode(header[156] || 48),
      start = offset + 512;
    const end = start + size;
    assert(end <= tar.length, "SLOP_CASH_ARCHIVE_TRUNCATED");
    const data = tar.subarray(start, end);
    offset = start + Math.ceil(size / 512) * 512;
    if (type === "g") {
      assert(size <= 4096, "SLOP_CASH_ARCHIVE_PAX");
      validatePax(data);
      continue;
    }
    assert(["0", "2", "5"].includes(type), "SLOP_CASH_ARCHIVE_TYPE");
    const prefix = tarString(header.subarray(345, 500));
    const rawName =
      (prefix ? prefix + "/" : "") + tarString(header.subarray(0, 100));
    const fullName = path(
      type === "5" && rawName.endsWith("/") ? rawName.slice(0, -1) : rawName,
    );
    assert(
      fullName === root || fullName.startsWith(root + "/"),
      "SLOP_CASH_ARCHIVE_ROOT",
    );
    const name = fullName === root ? "" : fullName.slice(root.length + 1);
    assert(!seen.has(name), "SLOP_CASH_ARCHIVE_DUPLICATE");
    seen.add(name);
    if (name === "") {
      assert(type === "5" && size === 0, "SLOP_CASH_ARCHIVE_ROOT");
      continue;
    }
    const expected = entries.get(name);
    assert(expected, "SLOP_CASH_ARCHIVE_UNEXPECTED_FILE");
    if (type === "5") {
      assert(
        (expected.type === "tree" || expected.type === "commit") && size === 0,
        "SLOP_CASH_ARCHIVE_MODE",
      );
      continue;
    }
    assert(expected.type === "blob", "SLOP_CASH_ARCHIVE_MODE");
    let bytes = data;
    if (type === "2") {
      assert(
        expected.mode === "120000" && size === 0,
        "SLOP_CASH_ARCHIVE_MODE",
      );
      const target = tarString(header.subarray(157, 257));
      safeSymlink(name, target, entries);
      bytes = Buffer.from(target);
    } else {
      assert(
        expected.mode === (mode & 0o111 ? "100755" : "100644"),
        "SLOP_CASH_ARCHIVE_MODE",
      );
      assert(
        !data
          .subarray(0, 128)
          .toString("utf8")
          .startsWith("version https://git-lfs.github.com/spec/v1"),
        "SLOP_CASH_SOURCE_LFS_UNAUTHORIZED",
      );
    }
    assert(
      bytes.length === expected.size && gitHash("blob", bytes) === expected.sha,
      "SLOP_CASH_ARCHIVE_BLOB_HASH",
    );
    files.push({
      path: name,
      mode: expected.mode,
      git_blob_sha: expected.sha,
      sha256: sha256(bytes),
      bytes: bytes.length,
    });
    if (keys.has(name)) keyFiles.set(name, Buffer.from(bytes));
  }
  assert(
    terminated &&
      seen.size === entries.size + 1 &&
      [...entries.keys()].every((name) => seen.has(name)),
    "SLOP_CASH_ARCHIVE_INCOMPLETE",
  );
  files.sort((a, b) =>
    Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)),
  );
  const required = (name: string, expected: string) => {
    const bytes = keyFiles.get(name);
    assert(
      bytes && sha256(bytes) === expected,
      "SLOP_CASH_SOURCE_PROFILE_HASH",
    );
    return bytes;
  };
  assert(
    utf8(required(PROFILE.toolchain.path, PROFILE.toolchain.sha256)) ===
      PROFILE.toolchain.value + "\n",
    "SLOP_CASH_SOURCE_TOOLCHAIN",
  );
  const lock = JSON.parse(
    utf8(required(PROFILE.lock.path, PROFILE.lock.sha256)),
  ) as { packages?: unknown[] };
  assert(
    Array.isArray(lock.packages) &&
      lock.packages.length === PROFILE.lock.package_count &&
      lock.packages.every((raw) => {
        const dependency = raw as { type?: string; rev?: string; url?: string };
        return (
          dependency.type === "git" &&
          typeof dependency.rev === "string" &&
          /^[a-f0-9]{40}$/.test(dependency.rev) &&
          typeof dependency.url === "string" &&
          dependency.url.startsWith("https://github.com/")
        );
      }),
    "SLOP_CASH_SOURCE_DEPENDENCY_LOCK",
  );
  const command_inventory = PROFILE.command_inventory.map((command) => {
    required(command.path, command.sha256);
    return { ...command, execution_authorized: false as const };
  });
  return {
    archive: {
      sha256: sha256(source.archive),
      compressed_bytes: source.archive.byteLength,
      expanded_bytes: tar.length,
      transport: source.transport,
    },
    source: {
      blob_count: files.length,
      tree_count:
        [...entries.values()].filter((entry) => entry.type === "tree").length +
        1,
      source_bytes: files.reduce((total, file) => total + file.bytes, 0),
      files_manifest_sha256: sha256(canonical(files)),
      git_tree_verified: true,
    },
    files,
    toolchain: { ...PROFILE.toolchain },
    command_inventory,
    dependencies: {
      lock_path: "lake-manifest.json",
      lock_sha256: PROFILE.lock.sha256,
      package_count: PROFILE.lock.package_count,
      acquired: false,
    },
    unmaterialized_gitlinks: PROFILE.unmaterialized_gitlinks.map((item) => ({
      ...item,
    })),
  };
}

async function fetched(
  url: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const response = await fetch(url, {
    redirect: "manual",
    credentials: "omit",
    signal,
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "spawn-source-acquisition-v1",
    },
  });
  assert(
    response.status === 200 &&
      response.url === url &&
      !response.redirected &&
      response.body,
    "SLOP_CASH_SOURCE_TRANSPORT",
    502,
  );
  const length = response.headers.get("content-length");
  assert(
    length === null || (/^[0-9]+$/.test(length) && Number(length) <= maxBytes),
    "SLOP_CASH_SOURCE_TRANSPORT_LIMIT",
    413,
  );
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      assert(size <= maxBytes, "SLOP_CASH_SOURCE_TRANSPORT_LIMIT", 413);
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}
async function publicSource(
  _request: RepositoryAcquisitionRequest,
  signal: AbortSignal,
): Promise<AcquisitionSource> {
  const repo = PROFILE.repository,
    base = "https://api.github.com/repos/" + repo.repository;
  const metadata = JSON.parse(utf8(await fetched(base, 128 * 1024, signal)));
  assert(
    String(metadata.id) === repo.repository_id &&
      metadata.full_name === repo.repository &&
      metadata.private === false,
    "SLOP_CASH_SOURCE_REPOSITORY_ID",
  );
  const commit = JSON.parse(
    utf8(
      await fetched(base + "/git/commits/" + repo.commit, 256 * 1024, signal),
    ),
  );
  assert(
    commit.sha === repo.commit && commit.tree?.sha === repo.tree,
    "SLOP_CASH_SOURCE_COMMIT_TREE",
  );
  const tree = JSON.parse(
    utf8(
      await fetched(
        base + "/git/trees/" + repo.tree + "?recursive=1",
        limits.metadata_bytes,
        signal,
      ),
    ),
  );
  const archive = await fetched(
    "https://codeload.github.com/" +
      repo.repository +
      "/legacy.tar.gz/" +
      repo.commit,
    limits.compressed_bytes,
    signal,
  );
  return { tree, archive, transport: "github_public_archive" };
}

export async function acquisitionServiceIdentity(): Promise<AcquisitionServiceIdentity> {
  const sources = await Promise.all([
    readFile(new URL("./contracts.ts", import.meta.url)),
    readFile(new URL("./acquisition.ts", import.meta.url)),
    readFile(new URL("./http.ts", import.meta.url)),
  ]);
  return {
    protocol: "spawn.slop-cash.source-acquisition.v1",
    implementation_sha256: sha256(
      canonical({
        contracts: sha256(sources[0]),
        acquisition: sha256(sources[1]),
        http: sha256(sources[2]),
      }),
    ),
    profile_hash: digest(PROFILE),
  };
}
async function readBounded(file: string, maximum: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    assert(
      stat.isFile() && stat.size <= maximum,
      "SLOP_CASH_SOURCE_CACHE_INVALID",
    );
    const bytes = await handle.readFile();
    assert(bytes.length === stat.size, "SLOP_CASH_SOURCE_CACHE_INVALID");
    return bytes;
  } finally {
    await handle.close();
  }
}
async function retainedFile(
  directory: string,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  const name = join(directory, key),
    temporary = join(
      directory,
      ".source-" + sha256(bytes) + "-" + randomUUID() + ".tmp",
    );
  const handle = await open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(bytes);
    await handle.chmod(0o400);
    await handle.sync();
    await handle.close();
    // link() atomically publishes the complete inode and never clobbers a final
    // content address. A killed writer leaves only an unreferenced private temp.
    try {
      await link(temporary, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      assert(
        sha256(await readBounded(name, bytes.length)) === sha256(bytes),
        "SLOP_CASH_SOURCE_CACHE_INVALID",
      );
    }
  } finally {
    await handle.close();
    await unlink(temporary).catch((error) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    });
  }
  const parent = await open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await parent.sync();
  } finally {
    await parent.close();
  }
}

/** One exclusive SQLite connection owns this acquisition state directory. The
 * OS releases its lock on a crash. A successor can resume a retained original;
 * another live process cannot independently claim absence or dispatch it. */
export async function createRepositoryAcquisitionService(options: {
  stateDirectory: string;
  loadSource?: (
    request: RepositoryAcquisitionRequest,
    signal: AbortSignal,
  ) => Promise<AcquisitionSource>;
}) {
  const identity = await acquisitionServiceIdentity();
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
  const directory = await lstat(options.stateDirectory);
  assert(
    directory.isDirectory() &&
      !directory.isSymbolicLink() &&
      directory.uid === process.getuid?.(),
    "SLOP_CASH_ACQUISITION_STATE_INVALID",
  );
  await chmod(options.stateDirectory, 0o700);
  const dbPath = join(options.stateDirectory, "acquisition.sqlite");
  try {
    const stat = await lstat(dbPath);
    assert(
      stat.isFile() && !stat.isSymbolicLink(),
      "SLOP_CASH_ACQUISITION_STATE_INVALID",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS service_identity(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS source_originals(preparation_id TEXT PRIMARY KEY,request TEXT NOT NULL,request_fingerprint TEXT NOT NULL,receipt TEXT); COMMIT;",
    );
    const saved = db
      .prepare("SELECT body FROM service_identity WHERE id=1")
      .get() as { body: string } | undefined;
    assert(
      !saved || saved.body === canonical(identity),
      "SLOP_CASH_ACQUISITION_STATE_IDENTITY",
    );
    if (!saved)
      db.prepare("INSERT INTO service_identity(id,body) VALUES(1,?)").run(
        canonical(identity),
      );
    await chmod(dbPath, 0o600);
  } catch (error) {
    db.close();
    throw error;
  }
  const pending = new Map<string, Promise<RepositoryAcquisitionReceipt>>();
  const request = (raw: unknown) => {
    const parsed = parseAcquisitionRequest(raw);
    assert(
      canonical(parsed.service_identity) === canonical(identity),
      "SLOP_CASH_ACQUISITION_IDENTITY",
    );
    return parsed;
  };
  const original = (input: RepositoryAcquisitionRequest) => {
    const row = db
      .prepare(
        "SELECT request,request_fingerprint,receipt FROM source_originals WHERE preparation_id=?",
      )
      .get(input.preparation_id) as
      | { request: string; request_fingerprint: string; receipt: string | null }
      | undefined;
    assert(
      !row ||
        (row.request_fingerprint === digest(input) &&
          row.request === canonical(input)),
      "SLOP_CASH_ACQUISITION_ORIGINAL_CONFLICT",
    );
    return row;
  };
  const readReceipt = async (
    input: RepositoryAcquisitionRequest,
    raw: string,
  ) => {
    const receipt = parseAcquisitionReceipt(JSON.parse(raw));
    assert(
      receipt.preparation_id === input.preparation_id &&
        receipt.request_hash === input.request_hash &&
        canonical(receipt.service_identity) === canonical(identity) &&
        receipt.receipt_hash === digest(acquisitionReceiptBody(receipt)),
      "SLOP_CASH_ACQUISITION_RECEIPT_INVALID",
    );
    const archive = await readBounded(
      join(options.stateDirectory, receipt.archive.sha256 + ".tar.gz"),
      limits.compressed_bytes,
    );
    assert(
      archive.length === receipt.archive.compressed_bytes &&
        sha256(archive) === receipt.archive.sha256,
      "SLOP_CASH_SOURCE_CACHE_INVALID",
    );
    const files = await readBounded(
      join(
        options.stateDirectory,
        receipt.source.files_manifest_sha256 + ".files.json",
      ),
      limits.metadata_bytes,
    );
    assert(
      sha256(files) === receipt.source.files_manifest_sha256,
      "SLOP_CASH_SOURCE_CACHE_INVALID",
    );
    return receipt;
  };
  return {
    identity: Object.freeze(identity),
    async acquire(
      raw: RepositoryAcquisitionRequest,
      signal: AbortSignal,
    ): Promise<RepositoryAcquisitionReceipt> {
      signal.throwIfAborted();
      const input = request(raw),
        saved = original(input);
      if (saved?.receipt) return readReceipt(input, saved.receipt);
      const existing = pending.get(input.preparation_id);
      if (existing) return existing;
      if (!saved)
        db.prepare(
          "INSERT INTO source_originals(preparation_id,request,request_fingerprint,receipt) VALUES(?,?,?,NULL)",
        ).run(input.preparation_id, canonical(input), digest(input));
      const task = (async () => {
        const boundedSignal = AbortSignal.any([
          signal,
          AbortSignal.timeout(60_000),
        ]);
        const source = await (options.loadSource ?? publicSource)(
          input,
          boundedSignal,
        );
        boundedSignal.throwIfAborted();
        const verified = verifyRepositoryArchive(source);
        boundedSignal.throwIfAborted();
        await retainedFile(
          options.stateDirectory,
          verified.archive.sha256 + ".tar.gz",
          source.archive,
        );
        await retainedFile(
          options.stateDirectory,
          verified.source.files_manifest_sha256 + ".files.json",
          Buffer.from(canonical(verified.files)),
        );
        const { files: _files, ...facts } = verified;
        const body = {
          schema_version:
            "spawn.slop-cash.repository-acquisition-receipt.v1" as const,
          preparation_id: input.preparation_id,
          request_hash: input.request_hash,
          service_identity: identity,
          repository: input.repository,
          ...facts,
          source: { ...facts.source, retained: true as const },
          repository_commands_executed: false as const,
          native_compute_authorization: null,
        };
        const receipt = parseAcquisitionReceipt({
          ...body,
          receipt_hash: digest(body),
        });
        db.prepare(
          "UPDATE source_originals SET receipt=? WHERE preparation_id=? AND request_fingerprint=?",
        ).run(canonical(receipt), input.preparation_id, digest(input));
        return receipt;
      })();
      pending.set(input.preparation_id, task);
      try {
        return await task;
      } finally {
        pending.delete(input.preparation_id);
      }
    },
    async reconcile(
      raw: RepositoryAcquisitionRequest,
      signal: AbortSignal,
    ): Promise<RepositoryAcquisitionObservation> {
      signal.throwIfAborted();
      const input = request(raw),
        saved = original(input);
      const receipt = saved?.receipt
        ? await readReceipt(input, saved.receipt)
        : null;
      signal.throwIfAborted();
      return {
        schema_version: "spawn.slop-cash.repository-acquisition-observation.v1",
        preparation_id: input.preparation_id,
        request_hash: input.request_hash,
        service_identity: identity,
        state: receipt ? "completed" : saved ? "pending" : "absent",
        resume_allowed: receipt === null && !pending.has(input.preparation_id),
        receipt,
      };
    },
    close() {
      assert(pending.size === 0, "SLOP_CASH_ACQUISITION_BUSY");
      db.close();
    },
  };
}
