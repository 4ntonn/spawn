import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
import {
  InstallationWalletEnrollments, type EnrollmentAuthority, type WalletEnrollment,
} from "../src/external-work/installation-wallet-enrollment";

const network = "eip155:84532";
const wallet = { setId: "set-a", walletId: "wallet-1", address: "0x00000000000000000000000000000000000000ab" };
const proofRef = "sha256:" + "5".repeat(64);
type Subject = { ownerId: string; installationId: string; epoch: number; hostId: string; accountRef: string };
const alice: Subject = { ownerId: "alice", installationId: "i-a", epoch: 1, hostId: "host", accountRef: "provider-a" };
const other = { ...alice, installationId: "i-b" };
const testScope = { project_ref: "registry", room_ref: "installations" };
type Proof = Pick<WalletEnrollment, "intentId" | "network" | "installationId" | "accountRef"> & typeof wallet & { createIntentId: string | null };
const verifiedProof = (record: WalletEnrollment) => ({ ...wallet, intentId: record.intentId,
  network: record.network, installationId: record.installationId, accountRef: record.accountRef,
  createIntentId: record.mode === "create" ? record.intentId : null });
const authority: EnrollmentAuthority<Subject, Proof> = {
  resolve: (subject, _action, installationId) => subject.installationId === installationId ? subject : null,
  verify: (intent, proof) => proof.intentId === intent.intentId && proof.network === intent.network &&
    proof.installationId === intent.installationId && proof.accountRef === intent.accountRef ? { ...proof, proofRef } : null,
};
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "spawn-enrollment-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return () => {
    const store = new SqliteWorkbenchStore(join(dir, "registry.sqlite"), testScope);
    cleanups.push(() => store.close());
    return { store, path: join(dir, "registry.sqlite"), registry: new InstallationWalletEnrollments(store, authority) };
  };
}

it("reserves one original across database connections and recovers after provider success and a lost reply", () => {
  const open = fixture();
  const a = open();
  const b = open();
  const request = { intentId: randomUUID(), mode: "create" as const, network } as const;
  const initial = a.registry.reserve(alice, "i-a", request);
  expect(b.registry.reserve(alice, "i-a", request)).toEqual(initial);
  expect(() => b.registry.reserve(alice, "i-a", { ...request, intentId: randomUUID() })).toThrow("CONFLICT");
  expect(() => b.registry.complete(alice, request.intentId, verifiedProof(initial))).toThrow("COMPLETION_DENIED");
  expect(a.registry.claimCreate(alice, request.intentId)?.intentId).toBe(request.intentId);
  expect(b.registry.claimCreate(alice, request.intentId)).toBeNull();
  a.store.close(); b.store.close();
  const reopened = open().registry;
  expect(reopened.current(alice, "i-a", network)?.intentId).toBe(request.intentId);
  expect(reopened.current(other, "i-b", network)).toBeNull();
  expect(reopened.inspect(alice, request.intentId).state).toBe("awaiting_provider");
  expect(() => reopened.receiveAddress(alice, request.intentId)).toThrow("WALLET_RECEIVE_DENIED");
  expect(reopened.claimCreate(alice, request.intentId)).toBeNull();
  expect(() => reopened.complete(alice, request.intentId, { ...verifiedProof(initial), intentId: randomUUID() })).toThrow("CONTROL_REQUIRED");
  const bound = reopened.complete(alice, request.intentId, verifiedProof(initial));
  expect(reopened.receiveAddress(alice, request.intentId)).toEqual({ network, address: wallet.address });
  expect(bound).toMatchObject({ ...wallet, state: "bound", proofRef });
  expect(reopened.complete(alice, request.intentId, verifiedProof(initial))).toEqual(bound);
});

it("requires exact owned inventory, preserves assignments after revoke, and permits explicit original reattachment", () => {
  const { registry } = fixture()();
  const a = registry.reserve(alice, "i-a", { mode: "attach", network, wallet, intentId: randomUUID() });
  expect(() => registry.claimCreate(alice, a.intentId)).toThrow("CREATE_DENIED");
  expect(() => registry.complete(alice, a.intentId, { ...verifiedProof(a), address: "0x" + "4".repeat(40) })).toThrow("ORIGINAL_CHANGED");
  registry.complete(alice, a.intentId, verifiedProof(a));
  const competing = registry.reserve(other, other.installationId, { mode: "attach", network, wallet, intentId: randomUUID() });
  expect(() => registry.complete(other, competing.intentId, verifiedProof(competing))).toThrow("ALREADY_ASSIGNED");
  const next = { ...alice, epoch: 2 };
  expect(() => registry.complete(next, a.intentId, verifiedProof(a))).toThrow("INSTALLATION_CHANGED");
  expect(() => registry.receiveAddress(next, a.intentId)).toThrow("INSTALLATION_CHANGED");
  expect(registry.revoke(next, a.intentId)).toMatchObject({ state: "revoked", proofRef });
  expect(() => registry.complete(alice, a.intentId, verifiedProof(a))).toThrow("COMPLETION_DENIED");
  expect(() => registry.receiveAddress(alice, a.intentId)).toThrow("WALLET_RECEIVE_DENIED");
  expect(() => registry.complete(other, competing.intentId, verifiedProof(competing))).toThrow("ALREADY_ASSIGNED");
  expect(() => registry.reserve(next, "i-a", { mode: "create", network, intentId: randomUUID() })).toThrow("ORIGINAL_ASSIGNMENT_REQUIRED");
  const replacement = { setId: "other-set", walletId: "other-wallet", address: "0x" + "4".repeat(40) };
  expect(() => registry.reserve(next, "i-a", { mode: "attach", network, wallet: replacement, intentId: randomUUID() }))
    .toThrow("ORIGINAL_ASSIGNMENT_REQUIRED");
  const reattached = registry.reserve(next, "i-a", { mode: "attach", network, wallet, intentId: randomUUID() });
  expect(registry.complete(next, reattached.intentId, verifiedProof(reattached))).toMatchObject({ epoch: 2, address: wallet.address });
  expect(() => registry.inspect(alice, reattached.intentId)).toThrow("WALLET_ACCESS_DENIED");
  expect(() => registry.revoke(alice, reattached.intentId)).toThrow("WALLET_ACCESS_DENIED");
  expect(registry.inspect(next, a.intentId).state).toBe("revoked");
});

it("isolates network, installation, host, provider account and owner, even with a known intent", () => {
  const { registry } = fixture()();
  const pending = registry.reserve(alice, "i-a", { mode: "attach", network, wallet, intentId: randomUUID() });
  expect(() => registry.inspect(other, pending.intentId)).toThrow("ACCESS_DENIED");
  expect(() => registry.revoke({ ...alice, ownerId: "other-owner" }, pending.intentId)).toThrow("ACCESS_DENIED");
  for (const identity of [{ ...alice, accountRef: "other-account" }, { ...alice, hostId: "other-host" }])
    expect(() => registry.complete(identity, pending.intentId, verifiedProof(pending))).toThrow("INSTALLATION_CHANGED");
  expect(() => registry.complete(alice, pending.intentId, { ...verifiedProof(pending), network: "eip155:8453" })).toThrow("CONTROL_REQUIRED");
  const main = registry.reserve(alice, "i-a", { mode: "attach", network: "eip155:8453", wallet, intentId: randomUUID() });
  expect(registry.complete(alice, main.intentId, verifiedProof(main)).state).toBe("bound");
  expect(registry.inspect(alice, pending.intentId).state).toBe("reserved");
});

it("keeps a revoked uncertain creation from automatically consuming a second wallet slot", () => {
  const { registry } = fixture()();
  const request = { mode: "create", intentId: randomUUID(), network } as const;
  registry.reserve(alice, "i-a", request);
  registry.claimCreate(alice, request.intentId);
  registry.revoke(alice, request.intentId);
  const next = { ...alice, epoch: 2 };
  expect(() => registry.reserve(next, "i-a", { ...request, intentId: randomUUID() })).toThrow("RECONCILE_OR_ATTACH");
  const recovered = registry.reserve(next, "i-a", { mode: "attach", network, wallet, intentId: randomUUID() });
  expect(() => registry.complete(next, recovered.intentId, verifiedProof(recovered))).toThrow("ORIGINAL_CREATE_REQUIRED");
  expect(registry.complete(next, recovered.intentId, { ...verifiedProof(recovered), createIntentId: request.intentId }).state).toBe("bound");
  expect(registry.inspect(next, request.intentId)).toMatchObject({ state: "revoked", proofRef, ...wallet });
});

it("grants one create dispatch to two independent Node processes on the same SQLite file", async () => {
  const { path, store, registry } = fixture()();
  const original = registry.reserve(alice, alice.installationId, { mode: "create", network, intentId: randomUUID() });
  store.close();
  const moduleURL = new URL("../src/external-work/installation-wallet-enrollment.ts", import.meta.url).href;
  const storeURL = new URL("../src/core/offline-workbench.mjs", import.meta.url).href;
  const child = `
    import { InstallationWalletEnrollments } from ${JSON.stringify(moduleURL)};
    import { SqliteWorkbenchStore } from ${JSON.stringify(storeURL)};
    const [path, scope, subject, id] = process.argv.slice(1);
    const store = new SqliteWorkbenchStore(path, JSON.parse(scope));
    const registry = new InstallationWalletEnrollments(store, {resolve: () => JSON.parse(subject)});
    try { console.log(Boolean(registry.claimCreate(null, id))); } finally { store.close(); }
  `;
  const args = ["--input-type=module", "--eval", child, path, JSON.stringify(testScope), JSON.stringify(alice), original.intentId];
  const run = promisify(execFile);
  const results = await Promise.all([run(process.execPath, args), run(process.execPath, args)]);
  expect(results.map(result => result.stdout.trim()).sort()).toEqual(["false", "true"]);
});

it("snapshots wallet/scope fields once and fails closed on throwing authority, revoked Proxies, and invalid clocks", () => {
  const { store } = fixture()();

  // Mutating wallet.address getter must be rejected without invoking it.
  let addrReads = 0;
  const mutatingWallet = {
    setId: wallet.setId,
    walletId: wallet.walletId,
    get address() {
      return ++addrReads <= 3 ? wallet.address : "0x" + "0".repeat(40);
    },
  };
  const okReg = new InstallationWalletEnrollments(store, authority);
  expect(() =>
    okReg.reserve(alice, "i-a", { mode: "attach", network, wallet: mutatingWallet, intentId: randomUUID() }),
  ).toThrow("WALLET_INVALID_ADDRESS");
  expect(addrReads).toBe(0);

  // Throwing authority.resolve and revoked Proxy authority must fail closed with WALLET_ACCESS_DENIED.
  const throwingResolve = new InstallationWalletEnrollments(store, {
    resolve: () => { throw new Error("authority store offline"); },
    verify: authority.verify,
  });
  expect(() =>
    throwingResolve.reserve(alice, "i-a", { mode: "create", network, intentId: randomUUID() }),
  ).toThrow("WALLET_ACCESS_DENIED");

  const revokedAuth = Proxy.revocable(authority, {});
  revokedAuth.revoke();
  const revokedReg = new InstallationWalletEnrollments(store, revokedAuth.proxy);
  expect(() =>
    revokedReg.reserve(alice, "i-a", { mode: "create", network, intentId: randomUUID() }),
  ).toThrow("WALLET_ACCESS_DENIED");

  // Throwing authority.verify must fail closed with WALLET_CONTROL_REQUIRED.
  const throwingVerify = new InstallationWalletEnrollments(store, {
    resolve: authority.resolve,
    verify: () => { throw new Error("verifier offline"); },
  });
  const pending = throwingVerify.reserve(alice, "i-a", { mode: "attach", network, wallet, intentId: randomUUID() });
  expect(() =>
    throwingVerify.complete(alice, pending.intentId, verifiedProof(pending)),
  ).toThrow("WALLET_CONTROL_REQUIRED");

  // Invalid / throwing clock on circle-attach must fail closed with WALLET_CLOCK_INVALID.
  const nanClockReg = new InstallationWalletEnrollments(store, authority, undefined, () => Number.NaN);
  expect(() =>
    nanClockReg.reserve(other, "i-b", { mode: "circle-attach", network, wallet, intentId: randomUUID() }),
  ).toThrow("WALLET_CLOCK_INVALID");

  const throwingClockReg = new InstallationWalletEnrollments(store, authority, undefined, () => {
    throw new Error("clock unavailable");
  });
  expect(() =>
    throwingClockReg.reserve(other, "i-b", { mode: "circle-attach", network, wallet, intentId: randomUUID() }),
  ).toThrow("WALLET_CLOCK_INVALID");

  // Boundary check against attachMessage() representable Date ceiling (8.64e15).
  const dummyHost = {
    listAgentWallets: async () => ({}),
    rpc: async () => null,
  };
  const outOfRangeId = randomUUID();
  const outOfRangeReg = new InstallationWalletEnrollments(store, authority, dummyHost, () => 8.64e15 - 300_000 + 1);
  expect(() =>
    outOfRangeReg.reserve(other, "i-b", { mode: "circle-attach", network, wallet, intentId: outOfRangeId }),
  ).toThrow("WALLET_CLOCK_INVALID");
  expect(outOfRangeReg.current(other, "i-b", network)).toBeNull();
  expect([...store.sql.exec("SELECT intentId FROM agent_wallet_attach_controls_v1 WHERE intentId=?", outOfRangeId)]).toEqual([]);

  const maxRepresentableId = randomUUID();
  const maxRepresentableReg = new InstallationWalletEnrollments(store, authority, dummyHost, () => 8.64e15 - 300_000);
  const reserved = maxRepresentableReg.reserve(other, "i-b", { mode: "circle-attach", network, wallet, intentId: maxRepresentableId });
  expect(reserved.intentId).toBe(maxRepresentableId);
  const challenge = maxRepresentableReg.circleAttachChallenge(other, maxRepresentableId);
  expect(challenge.expires).toBe(8.64e15);
  expect(challenge.message).toContain("Expires: +275760-09-13T00:00:00.000Z");
});
