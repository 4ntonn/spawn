import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, parse, resolve } from "node:path";
import { runnerAssert as assert } from "./runner-contracts.ts";
import { readFileBody, sameFile, statOptions } from "./git-checkout-files.ts";
import { descriptorPath, directoryFlags, sameInode, type PreparationGuard } from "./source-stage.ts";

export async function openGitInput(directory: string, signal: PreparationGuard, family: "history" | "dependency" = "history") {
  const error = family === "history" ? "SLOP_CASH_HISTORY_INPUT_" : "SLOP_CASH_DEPENDENCY_INPUT_";
  assert(process.platform === "linux" && typeof process.getuid === "function" &&
    typeof directory === "string" && isAbsolute(directory) && resolve(directory) === directory &&
    !/[\u0000-\u001f\u007f]/.test(directory), error + "PATH");
  type HeldDirectory = { handle: FileHandle; before: BigIntStats; path: string; contents: boolean };
  const held: HeldDirectory[] = [];
  const reads = new Map<string, BigIntStats>();
  const checkDirectory = async (path: string, contents: boolean) => {
    signal.throwIfAborted();
    const handle = await open(path, directoryFlags);
    try {
      const before = await handle.stat(statOptions);
      assert(before.isDirectory() && (before.uid === BigInt(process.getuid!()) || before.uid === 0n) &&
        (before.mode & 0o022n) === 0n, error + "PATH");
      held.push({ handle, before, path, contents });
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  };
  try {
    const rootPath = parse(directory).root;
    let root = await checkDirectory(rootPath, directory === rootPath);
    const names = directory.slice(rootPath.length).split("/").filter(Boolean);
    assert(family === "history" || (names.length <= 64 && Buffer.byteLength(directory) <= 4096), error + "PATH");
    for (const [index, name] of names.entries()) {
      root = await checkDirectory(join(descriptorPath(root), name), index === names.length - 1);
    }
    return {
      root,
      child(parent: FileHandle, name: string) {
        return checkDirectory(join(descriptorPath(parent), name), true);
      },
      async names(parent: FileHandle, names: Iterable<string>) {
        const expected = new Set(names);
        const stream = await opendir(descriptorPath(parent));
        for await (const entry of stream) {
          signal.throwIfAborted();
          assert(expected.delete(entry.name), error + "LAYOUT");
        }
        assert(expected.size === 0, error + "LAYOUT");
      },
      async read(parent: FileHandle, name: string, maximum: number) {
        signal.throwIfAborted();
        const path = join(descriptorPath(parent), name);
        const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const before = await handle.stat(statOptions);
          assert(before.isFile() && before.nlink === 1n && before.uid === BigInt(process.getuid!()) &&
            (before.mode & 0o022n) === 0n && before.size >= 0n && before.size <= BigInt(maximum),
          error + "FILE");
          const bytes = await readFileBody(handle, before, signal, error + "CHANGED");
          assert(sameFile(before, await handle.stat(statOptions)) &&
            sameFile(before, await lstat(path, statOptions)), error + "CHANGED");
          const prior = reads.get(path);
          assert(!prior || sameFile(prior, before), error + "CHANGED");
          reads.set(path, before);
          return bytes;
        } finally {
          await handle.close();
        }
      },
      async finish() {
        for (const [path, before] of reads) {
          signal.throwIfAborted();
          assert(sameFile(before, await lstat(path, statOptions)), error + "CHANGED");
        }
        for (const { path, handle, before, contents } of held) {
          signal.throwIfAborted();
          for (const after of [await handle.stat(statOptions), await lstat(path, statOptions)]) {
            assert(sameInode(before, after) && before.mode === after.mode && before.uid === after.uid &&
              (!contents || sameFile(before, after)), error + "CHANGED");
          }
        }
      },
      async close() { for (const { handle } of held.reverse()) await handle.close(); },
    };
  } catch (error) {
    for (const { handle } of held.reverse()) await handle.close();
    throw error;
  }
}
