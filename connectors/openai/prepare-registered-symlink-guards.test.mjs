import test from "node:test";
import assert from "node:assert/strict";
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareRegistered } from "./prepare-registered.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = resolve(HERE, "spawn");
const BARE = `asdk_app_${"a".repeat(32)}`;

test("rejects a dangling symlink targeting inside the template before touching the filesystem", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-dangling-"));
  try {
    const dangling = join(dir, "dangling-inside");
    await symlink(join(TEMPLATE, "nonexistent-inside"), dangling);

    await assert.rejects(
      prepareRegistered(BARE, dangling),
      /Output must be outside the template/,
    );
    await assert.rejects(
      prepareRegistered(BARE, join(dangling, "pkg")),
      /Output must be outside the template/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects a relative dangling symlink targeting inside the template", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-rel-dangling-"));
  try {
    const dangling = join(dir, "rel-dangling");
    const relTarget = relative(dir, join(TEMPLATE, "nonexistent-rel"));
    await symlink(relTarget, dangling);

    await assert.rejects(
      prepareRegistered(BARE, join(dangling, "nested", "pkg")),
      /Output must be outside the template/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects a chained dangling symlink that ultimately targets inside the template", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-chain-"));
  try {
    const hop1 = join(dir, "hop1");
    const hop2 = join(dir, "hop2");
    await symlink(join(TEMPLATE, "nonexistent-chain"), hop1);
    await symlink(hop1, hop2);

    await assert.rejects(
      prepareRegistered(BARE, join(hop2, "pkg")),
      /Output must be outside the template/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects a dangling symlink using symlink/.. traversal into the template before mkdir", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-dotdot-link-"));
  try {
    const linkToSub = join(dir, "link-to-skills");
    const danglingViaDotDot = join(dir, "dangling-via-dotdot");
    await symlink(join(TEMPLATE, "skills"), linkToSub);
    await symlink("link-to-skills/../nonexistent-inside", danglingViaDotDot);

    await assert.rejects(
      prepareRegistered(BARE, danglingViaDotDot),
      /Output must be outside the template/,
    );
    await assert.rejects(
      prepareRegistered(BARE, join(danglingViaDotDot, "pkg")),
      /Output must be outside the template/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects a raw output path using symlink/.. to enter the template", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-raw-dotdot-"));
  try {
    const linkToSub = join(dir, "link-to-skills");
    await symlink(join(TEMPLATE, "skills"), linkToSub);

    await assert.rejects(
      prepareRegistered(BARE, `${linkToSub}/../nonexistent-inside`),
      /Output must be outside the template/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects cyclic dangling symlinks with ELOOP", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-eloop-"));
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    await symlink(join(b, "x"), a);
    await symlink(join(a, "y"), b);

    await assert.rejects(prepareRegistered(BARE, a), { code: "ELOOP" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "rejects a POSIX backslash filename inside the template instead of canonicalizing it outside",
  { skip: process.platform === "win32" },
  async () => {
    // On POSIX `\` is a filename character, so this is one directory named
    // `sub\..\..\evil` inside the template. Splitting on `\` invented `..`
    // segments, canonicalized the path outside the template, let the guard
    // pass, created that directory inside the template, and only then did
    // cp refuse to copy the template into itself.
    // Run against a disposable copy of the module + template so the test
    // never creates or deletes anything under the real template: cleanup
    // removes only this test's own temporary directory.
    const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-backslash-"));
    try {
      const copyRoot = join(dir, "openai");
      await mkdir(copyRoot);
      await cp(join(HERE, "prepare-registered.mjs"), join(copyRoot, "prepare-registered.mjs"));
      await cp(TEMPLATE, join(copyRoot, "spawn"), { recursive: true });
      const { prepareRegistered: prepareCopy } = await import(
        pathToFileURL(join(copyRoot, "prepare-registered.mjs")).href
      );
      const copyTemplate = join(copyRoot, "spawn");

      // A pre-existing directory with that name (and content) inside the
      // disposable template must be left exactly as it was.
      const preExisting = join(copyTemplate, String.raw`sub\..\..\evil`);
      await mkdir(preExisting);
      await writeFile(join(preExisting, "sentinel.txt"), "keep\n");
      await assert.rejects(
        prepareCopy(BARE, preExisting),
        /Output must be outside the template/,
      );
      assert.equal(await readFile(join(preExisting, "sentinel.txt"), "utf8"), "keep\n");

      // And an absent one is rejected without being created.
      const absent = join(copyTemplate, String.raw`sub\..\..\evil-absent`);
      await assert.rejects(
        prepareCopy(BARE, absent),
        /Output must be outside the template/,
      );
      await assert.rejects(access(absent), { code: "ENOENT" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("refuses a symlinked template file instead of writing through it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "spawn-prepare-template-link-"));
  try {
    const copyRoot = join(dir, "openai");
    await mkdir(copyRoot);
    await cp(join(HERE, "prepare-registered.mjs"), join(copyRoot, "prepare-registered.mjs"));
    await cp(TEMPLATE, join(copyRoot, "spawn"), { recursive: true });
    // A template whose plugin.json is a symlink to a file outside the
    // package: cp preserves the link, so the manifest rewrite would
    // overwrite that outside file, breaking "never overwrite user files".
    const victim = join(dir, "victim.json");
    await writeFile(victim, '{"name":"keep-me"}\n');
    const manifest = join(copyRoot, "spawn", ".codex-plugin", "plugin.json");
    await rm(manifest);
    await symlink(victim, manifest);
    const { prepareRegistered: prepareCopy } = await import(
      pathToFileURL(join(copyRoot, "prepare-registered.mjs")).href
    );
    await assert.rejects(
      prepareCopy(BARE, join(dir, "pkg")),
      /symlink/i,
    );
    assert.equal(await readFile(victim, "utf8"), '{"name":"keep-me"}\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
