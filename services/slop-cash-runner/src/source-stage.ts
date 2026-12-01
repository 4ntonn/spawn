import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, opendir, rename, rmdir, symlink, unlink, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join, parse, resolve } from "node:path";
import { RunnerError, runnerAssert as assert } from "./runner-contracts.ts";

export const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export const descriptorPath = (handle: FileHandle) => "/proc/self/fd/" + handle.fd;
export const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;
const statOptions = { bigint: true } as const;

async function checkedDirectory(value: string, mode: 0o700 | 0o500) {
  assert(process.platform === "linux" && typeof process.getuid === "function" &&
    typeof value === "string" && isAbsolute(value) && resolve(value) === value &&
    !/[\u0000-\u001f\u007f]/.test(value),
  "SLOP_CASH_SOURCE_DESTINATION_INVALID");
  let handle: FileHandle | undefined;
  try {
    const root = parse(value).root;
    handle = await open(root, directoryFlags);
    const parts = value.slice(root.length).split("/").filter(Boolean);
    const check = async (leaf: boolean) => {
      const stat = await handle!.stat(statOptions);
      const uid = BigInt(process.getuid!());
      assert(stat.isDirectory() &&
        (stat.uid === uid || (!leaf && stat.uid === 0n)) &&
        (leaf ? (stat.mode & 0o7777n) === BigInt(mode) : (stat.mode & 0o022n) === 0n),
      "SLOP_CASH_SOURCE_DESTINATION_INVALID");
      return stat;
    };
    let stat = await check(parts.length === 0);
    for (let index = 0; index < parts.length; index++) {
      const next = await open(join(descriptorPath(handle), parts[index]), directoryFlags);
      await handle.close();
      handle = next;
      stat = await check(index === parts.length - 1);
    }
    const result = { path: value, handle, stat };
    handle = undefined;
    return result;
  } catch {
    throw new RunnerError("SLOP_CASH_SOURCE_DESTINATION_INVALID");
  } finally {
    await handle?.close();
  }
}

export function openPreparedCheckout(path: string) {
  return checkedDirectory(path, 0o500);
}

type OwnedDirectory = {
  stat: BigIntStats;
  children: Map<string, OwnedDirectory>;
  files: Map<string, BigIntStats>;
};
export type PreparationGuard = Pick<AbortSignal, "throwIfAborted">;
export type StageDirectory = { handle: FileHandle; owned: OwnedDirectory };

async function privateDirectory(path: string): Promise<StageDirectory> {
  const handle = await open(path, directoryFlags);
  try {
    const stat = await handle.stat(statOptions);
    assert(stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o077n) === 0n,
      "SLOP_CASH_SOURCE_DESTINATION_CHANGED");
    await handle.chmod(0o700);
    return { handle, owned: { stat, children: new Map(), files: new Map() } };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function checkDirectoryLink(path: string, owned: OwnedDirectory, mode?: bigint) {
  const stat = await lstat(path, statOptions);
  assert(stat.isDirectory() && sameInode(stat, owned.stat) &&
    stat.uid === BigInt(process.getuid!()) && (stat.mode & 0o077n) === 0n &&
    (mode === undefined || (stat.mode & 0o7777n) === mode),
  "SLOP_CASH_SOURCE_DESTINATION_CHANGED");
}

async function removeOwnedContents(directory: StageDirectory) {
  const stat = await directory.handle.stat(statOptions);
  assert(sameInode(stat, directory.owned.stat) && stat.uid === BigInt(process.getuid!()) &&
    (stat.mode & 0o077n) === 0n, "SLOP_CASH_SOURCE_DESTINATION_CHANGED");
  await directory.handle.chmod(0o700);
  for (const [name, owned] of directory.owned.files) {
    const path = join(descriptorPath(directory.handle), name);
    const current = await lstat(path, statOptions);
    assert(sameInode(current, owned) && current.uid === owned.uid &&
      (current.isFile() || current.isSymbolicLink()), "SLOP_CASH_SOURCE_DESTINATION_CHANGED");
    await unlink(path);
  }
  for (const [name, owned] of directory.owned.children) {
    const path = join(descriptorPath(directory.handle), name);
    await checkDirectoryLink(path, owned);
    const child = await open(path, directoryFlags);
    try {
      await removeOwnedContents({ handle: child, owned });
      await checkDirectoryLink(path, owned);
      await rmdir(path);
    } finally {
      await child.close();
    }
  }
}

async function removeOwnedStage(path: string, wrapper: StageDirectory) {
  try {
    await checkDirectoryLink(path, wrapper.owned);
    await removeOwnedContents(wrapper);
    await checkDirectoryLink(path, wrapper.owned);
    await rmdir(path);
  } catch {}
}

export async function createStageDirectory(parent: StageDirectory, name: string) {
  const path = join(descriptorPath(parent.handle), name);
  await mkdir(path, { mode: 0o700 });
  const child = await privateDirectory(path);
  parent.owned.children.set(name, child.owned);
  return child;
}

export async function sealStageDirectory(directory: StageDirectory) {
  await directory.handle.chmod(0o500);
  await directory.handle.sync();
}

export async function writeStageFile(
  directory: StageDirectory, name: string, bytes: Uint8Array, mode = 0o400,
) {
  const handle = await open(join(descriptorPath(directory.handle), name),
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    directory.owned.files.set(name, await handle.stat(statOptions));
    await handle.writeFile(bytes);
    await handle.chmod(mode);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeStageSymlink(directory: StageDirectory, name: string, target: string) {
  const path = join(descriptorPath(directory.handle), name);
  await symlink(target, path);
  const stat = await lstat(path, statOptions);
  assert(stat.isSymbolicLink() && stat.uid === BigInt(process.getuid!()),
    "SLOP_CASH_SOURCE_DESTINATION_CHANGED");
  directory.owned.files.set(name, stat);
}

async function checkParentLink(parent: Awaited<ReturnType<typeof checkedDirectory>>) {
  const current = await checkedDirectory(parent.path, 0o700);
  try {
    assert(sameInode(parent.stat, current.stat), "SLOP_CASH_SOURCE_DESTINATION_CHANGED");
  } finally {
    await current.handle.close();
  }
}

export async function createPreparedSourceStage(
  destinationParent: string, prefix: ".slop-source-" | ".slop-root-git-" | ".slop-dependency-git-", signal: PreparationGuard,
) {
  signal.throwIfAborted();
  const parent = await checkedDirectory(destinationParent, 0o700);
  let wrapper: StageDirectory | undefined;
  let wrapperPath: string | undefined;
  try {
    signal.throwIfAborted();
    wrapperPath = await mkdtemp(join(descriptorPath(parent.handle), prefix));
    wrapper = await privateDirectory(wrapperPath);
    const ownedWrapper = wrapper;
    const ownedPath = wrapperPath;
    const root = await createStageDirectory(wrapper, "source.stage");
    return {
      root,
      async publish(): Promise<string> {
        await checkParentLink(parent);
        const wrapperDescriptor = descriptorPath(ownedWrapper.handle);
        const stagingPath = join(wrapperDescriptor, "source.stage");
        const entries = await opendir(wrapperDescriptor);
        try {
          assert((await entries.read())?.name === "source.stage" && await entries.read() === null,
            "SLOP_CASH_SOURCE_DESTINATION_CHANGED");
        } finally {
          await entries.close();
        }
        await checkDirectoryLink(ownedPath, ownedWrapper.owned, 0o700n);
        await checkDirectoryLink(stagingPath, root.owned, 0o500n);
        signal.throwIfAborted();
        await rename(stagingPath, join(wrapperDescriptor, "source"));
        ownedWrapper.owned.children.delete("source.stage");
        ownedWrapper.owned.children.set("source", root.owned);
        await sealStageDirectory(ownedWrapper);
        await parent.handle.sync();
        await checkParentLink(parent);
        await checkDirectoryLink(ownedPath, ownedWrapper.owned, 0o500n);
        await checkDirectoryLink(join(wrapperDescriptor, "source"), root.owned, 0o500n);
        signal.throwIfAborted();
        return join(parent.path, basename(ownedPath), "source");
      },
      async close(published: boolean) {
        try {
          if (!published) await removeOwnedStage(ownedPath, ownedWrapper);
        } finally {
          await root.handle.close();
          await ownedWrapper.handle.close();
          await parent.handle.close();
        }
      },
    };
  } catch (error) {
    if (wrapper && wrapperPath) await removeOwnedStage(wrapperPath, wrapper);
    await wrapper?.handle.close();
    await parent.handle.close();
    throw error;
  }
}
