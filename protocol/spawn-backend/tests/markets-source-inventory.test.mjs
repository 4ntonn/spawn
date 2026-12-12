// Keep the offline inventory verifiable from a release archive, without Git.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolve, sep } from "node:path";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const inventory = JSON.parse(readFileSync(resolve(root, "protocol/markets-source-inventory.json"), "utf8"));

function gitBlob(path) {
  const bytes = readFileSync(resolve(root, path));
  return createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

test("offline Markets source pins match the shipped files", () => {
  assert.equal(inventory.schema, "spawn.public-source-inventory.v1");
  assert.ok(inventory.files.length > 0);
  const seen = new Set();
  const backend = resolve(root, "protocol/spawn-backend") + sep;
  const changed = [];
  for (const { path, git_blob_sha1 } of inventory.files) {
    assert.ok(/^protocol\/spawn-backend\/(src|tests)\/[a-zA-Z0-9_./-]+$/.test(path), path);
    assert.ok(resolve(root, path).startsWith(backend), path);
    assert.ok(!path.split("/").some(part => !part || part === "." || part === ".."), path);
    assert.ok(!seen.has(path), "Duplicate Markets inventory entry " + path);
    seen.add(path);
    if (gitBlob(path) !== git_blob_sha1) changed.push(path);
  }
  const common = "protocol/spawn-backend/src/common.ts";
  if (gitBlob(common) !== inventory.shared_common.public_blob) changed.push(common);
  assert.deepEqual(changed, [], "Review these changed sources and update their Git blob IDs in markets-source-inventory.json: " + changed.join(", "));
});
