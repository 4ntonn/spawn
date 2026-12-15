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
import { fileURLToPath, pathToFileURL } from "node:url";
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

  // APFS and NTFS are case-insensitive (APFS also normalization-insensitive),
  // and canonicalPath retains the typed casing of existing components, so a
  // case- or normalization-variant spelling of the template directory is
  // the same directory there. It must not read as outside the template.
  assert.equal(isOutsideTemplate("/repo/spawn", "/REPO/SPAWN/nested", posix), false);
  assert.equal(isOutsideTemplate("/repo/spawn", "/Repo/Spawn", posix), false);
  assert.equal(isOutsideTemplate("C:\\repo\\spawn", "c:\\REPO\\SPAWN\\nested", win32), false);
  assert.equal(
    isOutsideTemplate("/repo/caf\u00e9/spawn", "/repo/cafe\u0301/spawn/nested", posix),
    false,
  );
  // toLowerCase() is not simple case folding: word-final sigma (ς), the
  // micro sign (µ) and long s (ſ) keep their own lowercase forms, yet a
  // case-insensitive filesystem uppercases them onto Σ, Μ and S, so these
  // spellings name the template directory there too.
  assert.equal(isOutsideTemplate("C:\\\u03a3\\repo\\spawn", "C:\\\u03c2\\repo\\spawn\\pkg", win32), false);
  assert.equal(isOutsideTemplate("C:\\\u039c\\repo\\spawn", "C:\\\u00b5\\repo\\spawn\\pkg", win32), false);
  assert.equal(isOutsideTemplate("C:\\S\\repo\\spawn", "C:\\\u017f\\repo\\spawn\\pkg", win32), false);
  // A genuinely different sibling still counts as outside.
  assert.equal(isOutsideTemplate("/repo/spawn", "/REPO/spawn2/pkg", posix), true);
});

test("rejects an output inside the template spelled with different casing", async () => {
  // On a case-insensitive filesystem HERE/SPAWN is the template directory
  // itself, so this output would be created inside the template and the
  // template copied into itself.
  const out = join(HERE, "SPAWN", "pkg");
  await assert.rejects(prepareRegistered(BARE, out), /Output must be outside the template/);
  await assert.rejects(readFile(join(out, ".app.json"), "utf8"));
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
  // entry comparison skipped the CLI body and exited 0 with no output (macOS TMPDIR, linked checkouts).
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

test("CLI does not run when imported by an inline caller, but still runs preloaded as the entry point", () => {
  const script = join(HERE, "prepare-registered.mjs");

  // An inline (-e) caller naming this file as argv[1] must not trigger the CLI body.
  const inline = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href);", script],
    { encoding: "utf8" },
  );
  assert.equal(inline.status, 0, inline.stderr);
  assert.equal(inline.stdout, "");
  assert.equal(inline.stderr, "");

  // A preloaded run as the entry point still reports usage like a direct run.
  const preloaded = spawnSync(process.execPath, ["--import", script, script], { encoding: "utf8" });
  assert.equal(preloaded.status, 1);
  assert.match(preloaded.stderr, /^Usage: node connectors\/openai\/prepare-registered\.mjs /);

  // A --entry-url entry arrives as a file: URL; preloaded that way the CLI
  // must still report its usage error, not exit 0 silently.
  const entryUrl = spawnSync(
    process.execPath,
    ["--import", script, "--entry-url", pathToFileURL(script).href],
    { encoding: "utf8" },
  );
  assert.equal(entryUrl.status, 1);
  // --entry-url prints an ExperimentalWarning to stderr before the usage.
  assert.match(entryUrl.stderr, /(^|\n)Usage: node connectors\/openai\/prepare-registered\.mjs /);
});

test("CLI runs once when a suffixed instance is preloaded alongside the plain entry", async () => {
  // A suffixed instance (prepare-registered.mjs?v=2) is a different module
  // from the plain entry instance; without a suffix comparison both ran the
  // CLI body, so the second run failed EEXIST and the process exited 1
  // even though packaging had succeeded.
  const script = join(HERE, "prepare-registered.mjs");
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-suffixed-"));
  try {
    const out = join(dir, "packaged");
    const result = spawnSync(
      process.execPath,
      ["--import", `${pathToFileURL(script).href}?v=2`, script, DISPLAYED, out],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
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
