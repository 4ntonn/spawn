import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createPreparedSourceStage, createStageDirectory, sealStageDirectory, writeStageFile,
} from "../src/source-stage.ts";

async function removeTree(path) {
  if ((await lstat(path)).isDirectory()) {
    await chmod(path, 0o700);
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isDirectory()) await removeTree(join(path, entry.name));
    }
  }
  await rm(path, { recursive: true });
}

for (const prefix of [".slop-source-", ".slop-root-git-"]) {
  test(prefix + " cleanup preserves a populated nested directory substituted after its branch was checked", async (t) => {
    const parent = await mkdtemp(join(await realpath(homedir()), "slop-stage-cleanup-"));
    const stage = await createPreparedSourceStage(parent, prefix, new AbortController().signal);
    const first = await createStageDirectory(stage.root, "first");
    const later = await createStageDirectory(stage.root, "later");
    const laterInode = (await later.handle.stat({ bigint: true })).ino;
    const prototype = Object.getPrototypeOf(later.handle);
    const originalChmod = prototype.chmod;
    await writeStageFile(first, "owned", Buffer.from("original"));
    await writeStageFile(later, "owned", Buffer.from("original"));
    await sealStageDirectory(first);
    await sealStageDirectory(later);
    await first.handle.close();
    await later.handle.close();
    const wrapper = join(parent, (await readdir(parent))[0]);
    const firstPath = join(wrapper, "source.stage", "first");
    let substituted = false;
    t.mock.method(prototype, "chmod", async function (mode) {
      if (!substituted && mode === 0o700 && (await this.stat({ bigint: true })).ino === laterInode) {
        substituted = true;
        try { await rename(firstPath, join(parent, "original-first")); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        await mkdir(firstPath, { mode: 0o700 });
        await writeFile(join(firstPath, "keep"), "late replacement");
      }
      return originalChmod.call(this, mode);
    });
    try {
      await stage.close(false);
      assert.equal(substituted, true);
      assert.deepEqual(await readdir(firstPath), ["keep"]);
      assert.equal(await readFile(join(firstPath, "keep"), "utf8"), "late replacement");
      await assert.rejects(lstat(join(wrapper, "source")), { code: "ENOENT" });
    } finally {
      t.mock.restoreAll();
      await removeTree(parent);
    }
  });
}
