import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import {
  readFile,
  mkdtemp,
  rm,
  chmod,
  writeFile,
  readdir,
  stat,
} from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync, createGzip } from "node:zlib";
import { createHash } from "node:crypto";
import {
  verifyRepositoryArchive,
  createRepositoryAcquisitionService,
} from "../src/acquisition.ts";
import {
  REPOSITORY_SOURCE_PROFILE as PROFILE,
  parseAcquisitionRequest,
  canonicalRepositoryData as canonical,
} from "../src/contracts.ts";

let source;
const directories = [];
before(async () => {
  assert(
    process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH &&
      process.env.SLOP_CASH_SOURCE_TREE_PATH,
    "Pinned real-source prerequisites are required: SLOP_CASH_SOURCE_ARCHIVE_PATH and SLOP_CASH_SOURCE_TREE_PATH. No synthetic checkout substitutes.",
  );
  source = {
    tree: JSON.parse(
      await readFile(process.env.SLOP_CASH_SOURCE_TREE_PATH, "utf8"),
    ),
    archive: await readFile(process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH),
    transport: "controlled_exact_archive",
  };
  assert.equal(
    createHash("sha256").update(source.archive).digest("hex"),
    "ce7b41f37ecb04e02b3f200ca96ef44541a87cb5259d3150ddec0090e6061057",
  );
});
after(async () => {
  for (const directory of directories)
    await rm(directory, { recursive: true, force: true });
});
async function directory() {
  const result = await mkdtemp(join(tmpdir(), "slop-source-test-"));
  directories.push(result);
  return result;
}
const root = "SlopDotCash-proximityprize-a15abf5";
function member(
  name,
  { type = "0", mode = 0o664, data = Buffer.alloc(0), link = "" } = {},
) {
  const header = Buffer.alloc(512);
  const text = (offset, length, value) => {
    assert(Buffer.byteLength(value) < length);
    header.write(value, offset);
  };
  const octal = (offset, length, value) =>
    text(offset, length, value.toString(8).padStart(length - 1, "0"));
  text(0, 100, name);
  octal(100, 8, mode);
  octal(108, 8, 0);
  octal(116, 8, 0);
  octal(124, 12, data.length);
  octal(136, 12, 0);
  header.fill(32, 148, 156);
  header[156] = type.charCodeAt(0);
  text(157, 100, link);
  text(257, 6, "ustar");
  text(263, 3, "00");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  text(148, 8, checksum.toString(8).padStart(6, "0"));
  return Buffer.concat([
    header,
    data,
    Buffer.alloc((512 - (data.length % 512)) % 512),
  ]);
}
const archive = (...members) =>
  gzipSync(Buffer.concat([...members, Buffer.alloc(1024)]));
const rejects = (bytes, code) =>
  assert.throws(
    () => verifyRepositoryArchive({ ...source, archive: bytes }),
    (error) => error.code === code,
  );
const request = (identity, id = "a".repeat(32)) => ({
  schema_version: "spawn.slop-cash.repository-acquisition-request.v1",
  preparation_id: "slop_preparation_" + id,
  request_hash: "sha256:" + "b".repeat(64),
  service_identity: identity,
  repository: { ...PROFILE.repository },
});

test("verifies every actual source blob/tree and pins commands without executing them", () => {
  const result = verifyRepositoryArchive(source);
  assert.equal(result.source.blob_count, 10717);
  assert.equal(result.source.tree_count, 592);
  assert.equal(result.source.source_bytes, 132648075);
  assert.equal(result.archive.expanded_bytes, 141199360);
  assert.equal(
    result.source.files_manifest_sha256,
    "2ba720b6845cae5fb196669cc0183b6f7cb18b1e4da03fcb56d36bc2fc3c975e",
  );
  assert.equal(result.toolchain.value, "leanprover/lean4:v4.35.0");
  assert(
    result.command_inventory.every(
      (value) => value.execution_authorized === false,
    ),
  );
  assert.equal(result.dependencies.acquired, false);
  assert.equal(result.dependencies.package_count, 20);
  assert.deepEqual(
    result.unmaterialized_gitlinks,
    PROFILE.unmaterialized_gitlinks,
  );
});
test("rejects path traversal and absolute archive paths before extraction", () => {
  for (const name of [
    root + "/../escape",
    "/tmp/escape",
    root + "/a/../../escape",
    root + "/a\\escape",
  ])
    rejects(archive(member(name)), "SLOP_CASH_ARCHIVE_PATH");
});
test("rejects escaping symlinks, hardlinks and device/FIFO entries", () => {
  rejects(
    archive(
      member(root + "/CLAUDE.md", {
        type: "2",
        mode: 0o777,
        link: "../../escape",
      }),
    ),
    "SLOP_CASH_ARCHIVE_SYMLINK",
  );
  for (const type of ["1", "3", "4", "6"])
    rejects(
      archive(member(root + "/CLAUDE.md", { type })),
      "SLOP_CASH_ARCHIVE_TYPE",
    );
});
test("rejects duplicate entries, PAX path rewriting and submodule contents", () => {
  const dir = member(root, { type: "5", mode: 0o775 });
  rejects(archive(dir, dir), "SLOP_CASH_ARCHIVE_DUPLICATE");
  rejects(
    archive(
      member("pax_global_header", {
        type: "g",
        data: Buffer.from("23 path=../../outside\n"),
      }),
    ),
    "SLOP_CASH_ARCHIVE_PAX",
  );
  rejects(
    archive(member(root + "/external/zk-payments-confetti/payload")),
    "SLOP_CASH_ARCHIVE_UNEXPECTED_FILE",
  );
});
test("rejects blob corruption, missing members and forged tree metadata", () => {
  rejects(
    archive(member(root + "/.gitattributes", { data: Buffer.alloc(56, 120) })),
    "SLOP_CASH_ARCHIVE_BLOB_HASH",
  );
  rejects(
    archive(member(root, { type: "5", mode: 0o775 })),
    "SLOP_CASH_ARCHIVE_INCOMPLETE",
  );
  const tree = structuredClone(source.tree);
  tree.tree.find((entry) => entry.type === "blob").sha = "f".repeat(40);
  assert.throws(
    () => verifyRepositoryArchive({ ...source, tree }),
    (error) => error.code === "SLOP_CASH_SOURCE_TREE_HASH",
  );
});
test("enforces compressed and expanded acquisition bounds", async () => {
  rejects(
    Buffer.alloc(PROFILE.acquisition_limits.compressed_bytes + 1),
    "SLOP_CASH_ARCHIVE_COMPRESSED_LIMIT",
  );
  const gzip = createGzip(),
    parts = [],
    chunk = Buffer.alloc(1024 * 1024);
  const compressed = (async () => {
    for await (const part of gzip) parts.push(part);
  })();
  for (
    let i = 0;
    i <= PROFILE.acquisition_limits.expanded_bytes / chunk.length;
    i++
  )
    if (!gzip.write(chunk))
      await new Promise((resolve) => gzip.once("drain", resolve));
  gzip.end();
  await compressed;
  rejects(Buffer.concat(parts), "SLOP_CASH_ARCHIVE_EXPANSION_OR_FORMAT");
});
test("durably recovers the same completed original after acknowledgement loss/restart", async () => {
  const stateDirectory = await directory();
  let loads = 0;
  let service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => {
      loads++;
      return source;
    },
  });
  const input = request(service.identity);
  assert.equal(
    (await service.reconcile(input, AbortSignal.timeout(5000))).state,
    "absent",
  );
  const original = await service.acquire(input, AbortSignal.timeout(10000));
  assert.equal(original.native_compute_authorization, null);
  assert.equal(original.repository_commands_executed, false);
  service.close();
  service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => {
      throw new Error("replacement download forbidden");
    },
  });
  const recovered = await service.reconcile(input, AbortSignal.timeout(5000));
  assert.equal(recovered.state, "completed");
  assert.equal(recovered.resume_allowed, false);
  assert.equal(canonical(recovered.receipt), canonical(original));
  assert.equal(
    canonical(await service.acquire(input, AbortSignal.timeout(5000))),
    canonical(original),
  );
  assert.equal(loads, 1);
  await assert.rejects(
    service.acquire(
      { ...input, request_hash: "sha256:" + "c".repeat(64) },
      AbortSignal.timeout(5000),
    ),
    (error) => error.code === "SLOP_CASH_ACQUISITION_ORIGINAL_CONFLICT",
  );
  service.close();
});
test("exclusive ownership denies a competing server and resumes the original before dispatch", async () => {
  const stateDirectory = await directory();
  let service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => {
      throw new Error("injected crash before source download");
    },
  });
  const input = request(service.identity, "d".repeat(32));
  await assert.rejects(
    createRepositoryAcquisitionService({ stateDirectory }),
    /locked/,
  );
  await assert.rejects(
    service.acquire(input, AbortSignal.timeout(5000)),
    /injected crash/,
  );
  service.close();
  service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => source,
  });
  const observed = await service.reconcile(input, AbortSignal.timeout(5000));
  assert.equal(observed.state, "pending");
  assert.equal(observed.resume_allowed, true);
  const completed = await service.acquire(input, AbortSignal.timeout(10000));
  assert.equal(completed.preparation_id, input.preparation_id);
  assert.equal(completed.request_hash, input.request_hash);
  service.close();
});
test("live pending acquisition has no absence/resume claim and duplicate calls share one original", async () => {
  const stateDirectory = await directory();
  let release,
    loads = 0;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => {
      loads++;
      await barrier;
      return source;
    },
  });
  const input = request(service.identity, "e".repeat(32));
  const first = service.acquire(input, AbortSignal.timeout(10000));
  const pending = await service.reconcile(input, AbortSignal.timeout(5000));
  assert.equal(pending.state, "pending");
  assert.equal(pending.resume_allowed, false);
  const duplicate = service.acquire(input, AbortSignal.timeout(10000));
  release();
  assert.equal(canonical(await first), canonical(await duplicate));
  assert.equal(loads, 1);
  service.close();
});
test("corrupted retained bytes cannot produce a successful recovery receipt", async () => {
  const stateDirectory = await directory();
  const service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => source,
  });
  const input = request(service.identity, "f".repeat(32)),
    receipt = await service.acquire(input, AbortSignal.timeout(10000));
  const file = join(stateDirectory, receipt.archive.sha256 + ".tar.gz");
  await chmod(file, 0o600);
  await writeFile(file, "corrupt");
  await assert.rejects(
    service.reconcile(input, AbortSignal.timeout(5000)),
    (error) => error.code === "SLOP_CASH_SOURCE_CACHE_INVALID",
  );
  service.close();
});
test("a real partial-write SIGKILL leaves no final cache entry and the same original recovers", async () => {
  const stateDirectory = await directory();
  const child = spawn(
    process.execPath,
    [
      new URL("./acquisition-crash-child.mjs", import.meta.url).pathname,
      stateDirectory,
      process.env.SLOP_CASH_SOURCE_ARCHIVE_PATH,
      process.env.SLOP_CASH_SOURCE_TREE_PATH,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (bytes) => {
    output += bytes;
  });
  child.stderr.on("data", (bytes) => {
    output += bytes;
  });
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Crash probe exceeded deadline: " + output));
    }, 15_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  assert.equal(result.signal, "SIGKILL", output);
  const names = await readdir(stateDirectory),
    temporary = names.filter(
      (name) => name.startsWith(".source-") && name.endsWith(".tmp"),
    );
  assert.equal(temporary.length, 1);
  assert.equal((await stat(join(stateDirectory, temporary[0]))).size, 4096);
  assert(!names.some((name) => name.endsWith(".tar.gz")));
  const service = await createRepositoryAcquisitionService({
    stateDirectory,
    loadSource: async () => source,
  });
  const input = request(service.identity, "7".repeat(32)),
    pending = await service.reconcile(input, AbortSignal.timeout(5000));
  assert.equal(pending.state, "pending");
  assert.equal(pending.resume_allowed, true);
  const receipt = await service.acquire(input, AbortSignal.timeout(10_000));
  assert.equal(receipt.preparation_id, input.preparation_id);
  assert.equal(
    (await stat(join(stateDirectory, receipt.archive.sha256 + ".tar.gz"))).size,
    source.archive.length,
  );
  assert.equal(
    (await service.reconcile(input, AbortSignal.timeout(5000))).receipt
      .receipt_hash,
    receipt.receipt_hash,
  );
  service.close();
});
test("strict request contract denies terminal newlines and all compute/URL authority fields", async () => {
  const service = await createRepositoryAcquisitionService({
    stateDirectory: await directory(),
    loadSource: async () => source,
  });
  const input = request(service.identity);
  for (const value of [
    { ...input, preparation_id: input.preparation_id + "\n" },
    { ...input, request_hash: input.request_hash + "\n" },
    { ...input, url: "https://example.com" },
    { ...input, native_compute_authorization: {} },
    { ...input, commands: ["sh"] },
  ])
    assert.throws(() => parseAcquisitionRequest(value));
  service.close();
});
