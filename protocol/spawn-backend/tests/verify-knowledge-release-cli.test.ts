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
