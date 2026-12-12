import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { getAddress } from "ethers";
import { afterEach, expect, it } from "vitest";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
import {
  InstallationWalletEnrollments,
  type EnrollmentAuthority,
  type WalletEnrollment,
} from "../src/external-work/installation-wallet-enrollment";

type Subject = {
  ownerId: string;
  installationId: string;
  epoch: number;
  hostId: string;
  accountRef: string;
};
const alice: Subject = {
  ownerId: "alice",
  installationId: "i-a",
  epoch: 1,
  hostId: "host",
  accountRef: "provider-a",
};
const network = "eip155:84532" as const;
const lowerAddress = "0xab5801a7d398351b8be11c439e05c5b3259aec9b";
const validChecksum = getAddress(lowerAddress);
// Flip the case of the final hex letter so the mixed-case EIP-55 checksum is invalid.
const badChecksum = validChecksum.slice(0, -1) + (validChecksum.endsWith("B") ? "b" : "B");
const proofRef = "sha256:" + "5".repeat(64);

type Proof = {
  setId: string;
  walletId: string;
  address: string;
  createIntentId: string | null;
};
const authority: EnrollmentAuthority<Subject, Proof> = {
  resolve: (subject, _action, installationId) =>
    subject.installationId === installationId ? subject : null,
  verify: (_intent: Readonly<WalletEnrollment>, proof: Proof) => ({
    ...proof,
    proofRef,
  }),
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function registry() {
  const dir = mkdtempSync(join(tmpdir(), "spawn-enrollment-checksum-"));
  const store = new SqliteWorkbenchStore(join(dir, "registry.sqlite"), {
    project_ref: "registry",
    room_ref: "installations",
  });
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => store.close(),
  );
  return new InstallationWalletEnrollments(store, authority);
}

it("refuses a bad-checksum mixed-case address during reserve with WALLET_INVALID_ADDRESS", () => {
  const r = registry();
  let caught: unknown;
  try {
    r.reserve(alice, "i-a", {
      intentId: randomUUID(),
      mode: "attach",
      network,
      wallet: { setId: "set-a", walletId: "wallet-1", address: badChecksum },
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("WALLET_INVALID_ADDRESS");
  expect(r.current(alice, "i-a", network)).toBeNull();
});

it("refuses a bad-checksum mixed-case address returned by authority.verify during complete with WALLET_INVALID_ADDRESS", () => {
  const r = registry();
  const intentId = randomUUID();
  r.reserve(alice, "i-a", { intentId, mode: "create", network });
  r.claimCreate(alice, intentId);
  let caught: unknown;
  try {
    r.complete(alice, intentId, {
      setId: "set-a",
      walletId: "wallet-1",
      address: badChecksum,
      createIntentId: intentId,
    });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(Error);
  expect((caught as Error).message).toBe("WALLET_INVALID_ADDRESS");
  expect(r.inspect(alice, intentId).state).toBe("awaiting_provider");
});

it("still normalizes valid EIP-55 checksummed, all-lowercase, and all-uppercase addresses", () => {
  for (const addr of [validChecksum, lowerAddress, lowerAddress.replace("0x", "")]) {
    const formatted = addr.startsWith("0x") ? addr : "0x" + addr.toUpperCase();
    const r = registry();
    const reserved = r.reserve(alice, "i-a", {
      intentId: randomUUID(),
      mode: "attach",
      network,
      wallet: { setId: "set-a", walletId: "wallet-1", address: formatted },
    });
    expect(reserved.address).toBe(lowerAddress);
  }
});
