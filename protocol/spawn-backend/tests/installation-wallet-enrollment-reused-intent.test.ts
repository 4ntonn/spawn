import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
import {
  InstallationWalletEnrollments, type EnrollmentAuthority,
} from "../src/external-work/installation-wallet-enrollment";

type Subject = { ownerId: string; installationId: string; epoch: number; hostId: string; accountRef: string };
const alice: Subject = { ownerId: "alice", installationId: "i-a", epoch: 1, hostId: "host", accountRef: "provider-a" };
const bob: Subject = { ownerId: "bob", installationId: "i-b", epoch: 1, hostId: "host", accountRef: "provider-b" };
const wallet = { setId: "set-a", walletId: "wallet-1", address: "0x00000000000000000000000000000000000000ab" };
const authority: EnrollmentAuthority<Subject, never> = {
  resolve: (subject, _action, installationId) => subject.installationId === installationId ? subject : null,
  verify: () => null,
};
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function registry() {
  const dir = mkdtempSync(join(tmpdir(), "spawn-enrollment-intent-"));
  const store = new SqliteWorkbenchStore(join(dir, "registry.sqlite"), { project_ref: "registry", room_ref: "installations" });
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  return new InstallationWalletEnrollments(store, authority);
}

it("refuses an intent id already reserved on another network with the enrollment conflict", () => {
  const r = registry(), intentId = randomUUID();
  const first = r.reserve(alice, "i-a", { intentId, mode: "create", network: "eip155:84532" });
  expect(() => r.reserve(alice, "i-a", { intentId, mode: "create", network: "eip155:8453" }))
    .toThrow("WALLET_ENROLLMENT_CONFLICT");
  expect(r.current(alice, "i-a", "eip155:8453")).toBeNull();
  expect(r.inspect(alice, intentId)).toEqual(first);
  // A fresh intent for the other network is still accepted.
  expect(r.reserve(alice, "i-a", { intentId: randomUUID(), mode: "create", network: "eip155:8453" }).state).toBe("reserved");
});

it("refuses an intent id already reserved by another installation with the enrollment conflict", () => {
  const r = registry(), intentId = randomUUID();
  const first = r.reserve(alice, "i-a", { intentId, mode: "attach", network: "eip155:84532", wallet });
  expect(() => r.reserve(bob, "i-b", { intentId, mode: "attach", network: "eip155:84532", wallet }))
    .toThrow("WALLET_ENROLLMENT_CONFLICT");
  expect(r.current(bob, "i-b", "eip155:84532")).toBeNull();
  expect(r.inspect(alice, intentId)).toEqual(first);
});

it("refuses an intent id of a revoked earlier epoch with the enrollment conflict", () => {
  const r = registry(), intentId = randomUUID();
  r.reserve(alice, "i-a", { intentId, mode: "create", network: "eip155:84532" });
  const next = { ...alice, epoch: 2 };
  expect(r.revoke(next, intentId).state).toBe("revoked");
  expect(() => r.reserve(next, "i-a", { intentId, mode: "create", network: "eip155:84532" }))
    .toThrow("WALLET_ENROLLMENT_CONFLICT");
  expect(r.reserve(next, "i-a", { intentId: randomUUID(), mode: "create", network: "eip155:84532" }).epoch).toBe(2);
});
