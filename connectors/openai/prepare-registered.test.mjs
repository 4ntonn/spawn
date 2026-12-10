// Repro for: prepare-registered rejects the plugin_-prefixed app ID that
// OpenAI's own packaging docs tell the user to copy from the browser URL
// ("copy its technical ID from the browser URL. It starts with
// `plugin_asdk_app`", developers.openai.com/plugins/build/plugins).
// The stored .app.json keeps the canonical bare asdk_app_ form used by the
// reference plugins (openai/plugins canva/hubspot/notion/linear).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import {
  isOutsideTemplate,
  prepareRegistered,
  registeredAppMapping,
} from "./prepare-registered.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const HEX32 = "a".repeat(32);
const BARE = `asdk_app_${HEX32}`;
const DISPLAYED = `plugin_asdk_app_${HEX32}`;

test("accepts the plugin_-prefixed ID OpenAI displays and stores the bare form", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-"));
  try {
    const out = join(dir, "pkg");
    await prepareRegistered(DISPLAYED, out);
    const mapping = JSON.parse(await readFile(join(out, ".app.json"), "utf8"));
    assert.deepEqual(mapping, { apps: { spawn: { id: BARE } } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("registeredAppMapping normalizes the displayed form to the bare form", () => {
  assert.deepEqual(registeredAppMapping(DISPLAYED), {
    apps: { spawn: { id: BARE } },
  });
});

test("still accepts the bare canonical ID unchanged", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-"));
  try {
    const out = join(dir, "pkg");
    await prepareRegistered(BARE, out);
    const mapping = JSON.parse(await readFile(join(out, ".app.json"), "utf8"));
    assert.deepEqual(mapping, { apps: { spawn: { id: BARE } } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("still rejects a non-ID string", () => {
  assert.throws(() => registeredAppMapping("not-an-app-id"), /canonical asdk_app ID/);
  assert.throws(
    () => registeredAppMapping("plugin_asdk_app_short"),
    /canonical asdk_app ID/,
  );
});

test("packages into a new nested output directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-nested-"));
  try {
    const out = join(dir, "new-parent", "pkg");
    await prepareRegistered(BARE, out);
    const mapping = JSON.parse(await readFile(join(out, ".app.json"), "utf8"));
    assert.deepEqual(mapping, { apps: { spawn: { id: BARE } } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("isOutsideTemplate honors both POSIX and Windows path separators", () => {
  assert.equal(isOutsideTemplate("C:\\repo\\spawn", "C:\\tmp\\pkg", win32), true);
  assert.equal(isOutsideTemplate("C:\\repo\\spawn", "C:\\repo", win32), true);
  assert.equal(isOutsideTemplate("C:\\repo\\spawn", "D:\\out\\pkg", win32), true);
  assert.equal(isOutsideTemplate("C:\\repo\\spawn", "C:\\repo\\spawn", win32), false);
  assert.equal(isOutsideTemplate("C:\\repo\\spawn", "C:\\repo\\spawn\\nested", win32), false);
  assert.equal(isOutsideTemplate("C:\\repo\\spawn", "C:\\repo\\spawn\\..nested", win32), false);
  assert.equal(isOutsideTemplate("/repo/spawn", "/tmp/pkg", posix), true);
  assert.equal(isOutsideTemplate("/repo/spawn", "/repo", posix), true);
  assert.equal(isOutsideTemplate("/repo/spawn", "/repo/spawn", posix), false);
  assert.equal(isOutsideTemplate("/repo/spawn", "/repo/spawn/nested", posix), false);
  assert.equal(isOutsideTemplate("/repo/spawn", "/repo/spawn/..nested", posix), false);
});

test("rejects missing, non-string, or blank outputDirectory before touching the filesystem", async () => {
  for (const badOut of ["", "   ", null, undefined, 42]) {
    await assert.rejects(
      prepareRegistered(BARE, badOut),
      /Output directory must be a non-empty path/,
    );
  }
});

test("CLI runs when invoked through a symlinked directory path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-cli-"));
  try {
    const linkDir = join(dir, "openai-link");
    const out = join(dir, "packaged");
    await symlink(HERE, linkDir);
    const result = spawnSync(
      process.execPath,
      [join(linkDir, "prepare-registered.mjs"), DISPLAYED, out],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      status: "packaged_not_installed",
      format: "codex-compatibility",
      installed: false,
    });
    const mapping = JSON.parse(await readFile(join(out, ".app.json"), "utf8"));
    assert.deepEqual(mapping, { apps: { spawn: { id: BARE } } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI still reports its usage when it is reached through a symlinked directory", async () => {
  // Node resolves symlinks for import.meta.url but keeps process.argv[1] as typed, so a lexical
  // entry comparison skipped the CLI body and exited 0 with no output (macOS TMPDIR, linked checkouts and Windows junctions can all produce that mismatch). The CLI must still validate its arguments.
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-"));
  try {
    const aliasDir = join(dir, "linked-connectors");
    await symlink(
      HERE,
      aliasDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    const result = spawnSync(process.execPath, [join(aliasDir, "prepare-registered.mjs")], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^Usage: node connectors\/openai\/prepare-registered\.mjs /);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("importing the module from an inline caller does not run the CLI", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-cli-entry-"));
  try {
    const aliasDir = join(dir, "linked-connectors");
    await symlink(
      HERE,
      aliasDir,
      process.platform === "win32" ? "junction" : "dir",
    );
    const inlineImport =
      "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href)";
    for (const entry of [
      join(HERE, "prepare-registered.mjs"),
      join(aliasDir, "prepare-registered.mjs"),
    ]) {
      const result = spawnSync(
        process.execPath,
        ["--input-type=module", "-e", inlineImport, entry],
        { encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
