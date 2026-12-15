import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, symlinkSync, linkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { catalogueDigest, encodePublicBackroomCatalogue, projectBackroomCatalogue } from "./project-backroom-catalogue.mjs";

const published = JSON.parse(readFileSync(new URL("../catalogue/backroom-manifests.v1.json", import.meta.url), "utf8"));
function nativeFixture() {
  const { source_catalogue_sha256: ignored, ...native } = structuredClone(published);
  native.schema_version = "spawn.backroom-manifests.v1";
  native.manifests = native.manifests.map((m, index) => {
    const { source_manifest_sha256: original, manifest_sha256: previous, ...source } = m;
    source.schema_version = "spawn.backroom-manifest.v1";
    source.native_target_room_id = source.source_kind === "nativeTarget" ? "room_" + index.toString(16).padStart(32, "0") : null;
    return { ...source, manifest_sha256: catalogueDigest(source) };
  });
  return native;
}

test("deterministically removes all installation bindings and retains source/content digests", () => {
  const source = nativeFixture(), before = JSON.stringify(source), result = projectBackroomCatalogue(source);
  assert.equal(JSON.stringify(source), before);
  assert.equal(result.source_catalogue_sha256, catalogueDigest(source));
  assert.equal(result.manifests.length, 111);
  assert.doesNotMatch(JSON.stringify(result), /\broom_[a-f0-9]{32}\b/);
  for (let i = 0; i < result.manifests.length; i++) {
    const { manifest_sha256, ...m } = result.manifests[i];
    assert.equal(m.source_manifest_sha256, source.manifests[i].manifest_sha256);
    assert.equal(manifest_sha256, catalogueDigest(m));
  }
  assert.equal(encodePublicBackroomCatalogue(source), JSON.stringify(result, null, 2) + "\n");
});

test("rejects new private fields and corrupt source hashes before projection", () => {
  const extra = nativeFixture(); extra.manifests[0].operator = "unpublished";
  assert.throws(() => projectBackroomCatalogue(extra), /fields changed/);
  const nested = nativeFixture(); nested.manifests[0].services[0].private_endpoint = "unpublished";
  const { manifest_sha256, ...payload } = nested.manifests[0];
  nested.manifests[0].manifest_sha256 = catalogueDigest(payload);
  assert.throws(() => projectBackroomCatalogue(nested), /fields changed/);
  const corrupt = nativeFixture(); corrupt.manifests[0].custodian.persona += " changed";
  assert.throws(() => projectBackroomCatalogue(corrupt), /digest mismatch/);
});

test("CLI check fails when native source changed and never rewrites the retained public file", () => {
  const directory = mkdtempSync(join(tmpdir(), "spawn-catalogue-projection-"));
  try {
    const source = nativeFixture(), input = join(directory, "source.json"), output = join(directory, "public.json");
    const encoded = encodePublicBackroomCatalogue(source);
    writeFileSync(input, JSON.stringify(source)); writeFileSync(output, encoded);
    const command = fileURLToPath(new URL("./project-backroom-catalogue.mjs", import.meta.url));
    const run = () => spawnSync(process.execPath, [command, input, output, "--check"], { encoding: "utf8" });
    assert.equal(run().status, 0);
    source.registry_sha256 = "b".repeat(64); writeFileSync(input, JSON.stringify(source));
    const stale = run(); assert.equal(stale.status, 1); assert.match(stale.stderr, /stale/);
    assert.equal(readFileSync(output, "utf8"), encoded);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("CLI refuses an output that is the source through a symlink or hard link", () => {
  const directory = mkdtempSync(join(tmpdir(), "spawn-catalogue-projection-"));
  try {
    const source = nativeFixture(), input = join(directory, "source.json");
    const original = JSON.stringify(source);
    writeFileSync(input, original);
    const command = fileURLToPath(new URL("./project-backroom-catalogue.mjs", import.meta.url));
    for (const [name, link] of [["alias.json", symlinkSync], ["hardlink.json", linkSync]]) {
      const output = join(directory, name);
      link(input, output);
      const run = spawnSync(process.execPath, [command, input, output], { encoding: "utf8" });
      assert.equal(run.status, 1, name);
      assert.match(run.stderr, /different files/, name);
      assert.equal(readFileSync(input, "utf8"), original, name);
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
