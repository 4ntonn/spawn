import { REPOSITORY_SOURCE_PROFILE as PROFILE } from "./contracts.ts";
import { sha256 } from "./git-object.ts";
import { runnerAssert } from "./runner-contracts.ts";
import type { VerifiedPreparedSource } from "./source-materializer.ts";

interface LakePackagePin {
  name: string;
  scope: string;
  type: "git";
  url: string;
  rev: string;
  inputRev: string;
  subDir: null;
  configFile: string;
  manifestFile: string;
  inherited: boolean;
}
interface LakeLock {
  version: "1.3.0";
  packagesDir: ".lake/packages";
  packages: LakePackagePin[];
}

export function lockedLakePackages(source: VerifiedPreparedSource) {
  const bytes = source.readFile(PROFILE.lock.path);
  runnerAssert(sha256(bytes) === PROFILE.lock.sha256, "SLOP_CASH_PREPARATION_SOURCE_HASH");
  const lock = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as LakeLock;
  runnerAssert(
    lock.version === "1.3.0" &&
      lock.packagesDir === ".lake/packages" &&
      lock.packages.length === PROFILE.lock.package_count,
    "SLOP_CASH_PREPARATION_LOCK_UNSUPPORTED",
  );
  return lock.packages.map((entry) => {
    runnerAssert(
      entry.type === "git" &&
        entry.subDir === null &&
        (entry.name === "«doc-gen4»" || /^[A-Za-z][A-Za-z0-9]*$/.test(entry.name)),
      "SLOP_CASH_PREPARATION_LOCK_UNSUPPORTED",
    );
    const directoryName = entry.name === "«doc-gen4»" ? "doc-gen4" : entry.name;
    return {
      ...entry,
      checkout_path: lock.packagesDir + "/" + directoryName,
      package_path: lock.packagesDir + "/" + directoryName,
    };
  });
}
