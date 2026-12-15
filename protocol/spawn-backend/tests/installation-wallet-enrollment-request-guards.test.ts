import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
const validWallet = {
  setId: "set-a",
  walletId: "wallet-1",
  address: "0xab5801a7d398351b8be11c439e05c5b3259aec9b",
};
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
  const dir = mkdtempSync(join(tmpdir(), "spawn-enrollment-req-guards-"));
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

describe("InstallationWalletEnrollments.reserve request guards", () => {
  it("fails closed with WALLET_INVALID_INTENT on null, revoked Proxy, and throwing getter requests", () => {
    const r = registry();

    expect(() => r.reserve(alice, "i-a", null as never)).toThrow(
      "WALLET_INVALID_INTENT",
    );

    const revoked = Proxy.revocable(
      { intentId: randomUUID(), mode: "create" as const, network },
      {},
    );
    revoked.revoke();
    expect(() => r.reserve(alice, "i-a", revoked.proxy)).toThrow(
      "WALLET_INVALID_INTENT",
    );

    const throwingMode = {
      intentId: randomUUID(),
      network,
      get mode() {
        throw new Error("hostile mode getter");
      },
    };
    expect(() => r.reserve(alice, "i-a", throwingMode as never)).toThrow(
      "WALLET_INVALID_INTENT",
    );

    const throwingWallet = {
      intentId: randomUUID(),
      mode: "attach" as const,
      network,
      get wallet() {
        throw new Error("hostile wallet getter");
      },
    };
    expect(() => r.reserve(alice, "i-a", throwingWallet as never)).toThrow(
      "WALLET_INVALID_INVENTORY",
    );

    expect(r.current(alice, "i-a", network)).toBeNull();
  });

  it("rejects prototype-inherited and accessor-backed request fields in reserve", () => {
    const r = registry();

    const inherited = Object.create({
      intentId: randomUUID(),
      mode: "create",
      network,
    });
    expect(() => r.reserve(alice, "i-a", inherited)).toThrow(
      "WALLET_INVALID_INTENT",
    );

    const getterRequest = {
      intentId: randomUUID(),
      network,
      get mode() {
        return "create";
      },
    };
    expect(() => r.reserve(alice, "i-a", getterRequest as never)).toThrow(
      "WALLET_INVALID_INTENT",
    );

    const getterWallet = {
      intentId: randomUUID(),
      mode: "attach" as const,
      network,
      get wallet() {
        return validWallet;
      },
    };
    expect(() => r.reserve(alice, "i-a", getterWallet as never)).toThrow(
      "WALLET_INVALID_INVENTORY",
    );

    expect(r.current(alice, "i-a", network)).toBeNull();
  });
});
