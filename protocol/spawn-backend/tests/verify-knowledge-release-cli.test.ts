import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("../../workbench/verify-knowledge-release.mjs", import.meta.url));

function makeStubRings(dir: string) {
  const ringsDir = join(dir, "rings");
  mkdirSync(join(ringsDir, "dist", "client"), { recursive: true });
  writeFileSync(
    join(ringsDir, "dist", "client", "knowledge-release-attestation.js"),
    "export async function verifyAttestedKnowledgeRelease() { return { ok: false }; }\n",
  );
  return ringsDir;
}

describe("verify-knowledge-release CLI regular-file guard", () => {
  it.skipIf(process.platform === "win32")("reads the validated descriptor when its pathname is replaced", () => {
    const dir = mkdtempSync(join(tmpdir(), "vkr-cli-race-"));
    try {
      const ringsDir = makeStubRings(dir);
      const input = join(dir, "input.json");
      const trust = join(dir, "trust.json");
      const fifo = join(dir, "replacement.fifo");
      writeFileSync(input, "{}");
      writeFileSync(trust, "{}");
      expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
      const preload = join(dir, "replace-input.mjs");
      writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const target = ${JSON.stringify(input)};
let replaced = false;
function replace(path) {
  if (path !== target || replaced) return;
  fs.renameSync(target, target + '.original');
  fs.symlinkSync(${JSON.stringify(fifo)}, target);
  replaced = true;
  process.stderr.write('input path replaced\\n');
}
const originalStat = fs.promises.stat;
fs.promises.stat = async (path, ...args) => {
  const info = await originalStat(path, ...args);
  replace(path);
  return info;
};
const originalOpen = fs.promises.open;
fs.promises.open = async (path, ...args) => {
  const file = await originalOpen(path, ...args);
  replace(path);
  return file;
};
syncBuiltinESMExports();
`);
      const run = spawnSync(process.execPath, ["--import", preload, cli,
        "--rings", ringsDir, "--release", input, "--trust", trust],
      { encoding: "utf8", timeout: 3_000 });
      expect(run.stderr).toContain("input path replaced");
      expect(run.error).toBeUndefined();
      expect(run.signal).toBeNull();
      expect(run.status).toBe(1);
      expect(JSON.parse(run.stdout).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["within the size limit", "{}" + " ".repeat(512 * 1024 - 2), 1],
    ["over the size limit", "{}" + " ".repeat(512 * 1024 - 1), 2],
    ["invalid JSON", "{", 2],
    ["duplicate keys", '{"schema":"x","schema":"y"}', 2],
    ["nested duplicate keys", '{"expected":{"releaseId":"a","releaseId":"b"}}', 2],
    ["escaped duplicate keys", '{"schema":"x","\\u0073chema":"y"}', 2],
    ["invalid UTF-8", Buffer.from([0xff]), 2],
  ] as const)("preserves handling for regular files %s", (_label, bytes, expected) => {
    const dir = mkdtempSync(join(tmpdir(), "vkr-cli-bounded-"));
    try {
      const ringsDir = makeStubRings(dir);
      const input = join(dir, "input.json");
      const trust = join(dir, "trust.json");
      writeFileSync(input, bytes);
      writeFileSync(trust, "{}");
      const run = spawnSync(process.execPath, [cli, "--rings", ringsDir,
        "--release", input, "--trust", trust], { encoding: "utf8", timeout: 3_000 });
      expect(run.error).toBeUndefined();
      expect(run.signal).toBeNull();
      expect(run.status).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails fast with exit code 2 on non-regular inputs such as directories and FIFOs", () => {
    const dir = mkdtempSync(join(tmpdir(), "vkr-cli-"));
    try {
      const ringsDir = makeStubRings(dir);
      const validJson = join(dir, "valid.json");
      writeFileSync(validJson, "{}");
      const subDir = join(dir, "subdir");
      mkdirSync(subDir);

      const dirRun = spawnSync(
        process.execPath,
        [cli, "--rings", ringsDir, "--release", subDir, "--trust", validJson],
        { encoding: "utf8", timeout: 5_000 },
      );
      expect(dirRun.error).toBeUndefined();
      expect(dirRun.signal).toBeNull();
      expect(dirRun.status).toBe(2);
      expect(dirRun.stderr).toContain("readable UTF-8 JSON file");

      if (process.platform !== "win32") {
        const fifoPath = join(dir, "input.fifo");
        const mkfifo = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
        if (mkfifo.status === 0) {
          const fifoRun = spawnSync(
            process.execPath,
            [cli, "--rings", ringsDir, "--release", fifoPath, "--trust", validJson],
            { encoding: "utf8", timeout: 5_000 },
          );
          expect(fifoRun.error).toBeUndefined();
          expect(fifoRun.signal).toBeNull();
          expect(fifoRun.status).toBe(2);
          expect(fifoRun.stderr).toContain("readable UTF-8 JSON file");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
