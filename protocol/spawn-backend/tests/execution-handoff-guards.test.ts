import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { prepare, readDelivery, runPinnedVerifier } from "../../verification/execution/handoff.mjs";

const fixturesDir = fileURLToPath(
  new URL("../../verification/execution/fixtures/", import.meta.url),
);
const tempDir = mkdtempSync(join(tmpdir(), "spawn-handoff-guards-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

const fixtureDelivery = JSON.parse(
  readFileSync(join(fixturesDir, "delivery.json"), "utf8"),
);
const fixtureInput = readFileSync(join(fixturesDir, "input.txt"));
const fixtureArtifact = readFileSync(join(fixturesDir, "count.le32"));

describe("execution handoff UTF-8, byte-snapshot, and verifier guards", () => {
  it("rejects delivery files containing invalid UTF-8 bytes instead of silently substituting U+FFFD", () => {
    const invalidUtf8 = Buffer.concat([
      Buffer.from('{"text":"', "utf8"),
      Buffer.from([0xff]),
      Buffer.from('"}', "utf8"),
    ]);
    const path = join(tempDir, "invalid-utf8.json");
    writeFileSync(path, invalidUtf8);

    expect(() => readDelivery(path)).toThrow();
  });

  it("rejects non-Uint8Array input or selectedArtifact with wrong fixture size before hashing or concat", async () => {
    const stringArtifact = fixtureArtifact.toString("latin1");
    await expect(
      prepare(
        fixtureDelivery,
        "stage-01",
        fixtureInput,
        stringArtifact as unknown as Uint8Array,
      ),
    ).rejects.toThrow("wrong fixture size");

    await expect(
      prepare(
        fixtureDelivery,
        "stage-01",
        "not-a-uint8array" as unknown as Uint8Array,
        fixtureArtifact,
      ),
    ).rejects.toThrow("wrong fixture size");
  });

  it("snapshots input and selectedArtifact bytes before awaiting envelope verification", async () => {
    const mutableInput = Buffer.from(fixtureInput);
    const mutableArtifact = Buffer.from(fixtureArtifact);
    const expectedInputHash = createHash("sha256").update(fixtureInput).digest();

    const pending = prepare(
      fixtureDelivery,
      "stage-01",
      mutableInput,
      mutableArtifact,
    );
    // Mutate caller-owned buffers synchronously before verifyEnvelope resolves.
    mutableInput.fill(0x41);
    mutableArtifact.fill(0x00);

    const prepared = await pending;
    expect(prepared.guestInput.subarray(36)).toEqual(fixtureInput);
    expect(prepared.expectedJournal.subarray(32, 64)).toEqual(expectedInputHash);
    expect(prepared.expectedJournal.subarray(64)).toEqual(fixtureArtifact);
  });

  it("rejects non-canonical expectedSha256 and non-string localVerifier in runPinnedVerifier", () => {
    expect(() =>
      runPinnedVerifier("/bin/true", "NOT-A-VALID-HEX-DIGEST", [], Buffer.alloc(0), "test"),
    ).toThrow("unapproved local verifier");

    expect(() =>
      runPinnedVerifier(
        null as unknown as string,
        "a".repeat(64),
        [],
        Buffer.alloc(0),
        "test",
      ),
    ).toThrow("unapproved local verifier");
  });
});
