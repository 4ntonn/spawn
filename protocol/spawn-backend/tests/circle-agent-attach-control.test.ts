import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Interface, Wallet, computeAddress, hashMessage, recoverAddress } from "ethers";
import { afterEach, expect, it } from "vitest";

import { hash } from "../src/common";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
import { InstallationWalletEnrollments, type EnrollmentAuthority, type AgentWalletNetwork } from "../src/external-work/installation-wallet-enrollment";
import type { CircleAttachHost } from "../src/external-work/circle-agent-attach-control";

const alice = { ownerId: "owner", installationId: "install", hostId: "isolated-host", accountRef: "provider-user", epoch: 7 };
const network = "eip155:84532" as const;
const wallet = { address: "0x" + "a1".repeat(20), walletId: "genuine-wallet-id", setId: "genuine-set-id" };
const signer = Wallet.createRandom().signingKey; // ephemeral offline fixture
const signatureFor = (message: string) => signer.sign(hashMessage(message)).serialized;
const contract = new Interface(["function isValidSignature(bytes32,bytes) view returns (bytes4)"]);
const blockHash = "0x" + "bd".repeat(32);
const pin = { blockHash, requireCanonical: true };
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture(testNetwork: AgentWalletNetwork = network, lostCreate = false, initiallyQualified = true,
  mode: "attach" | "circle-attach" = "circle-attach") {
  let now = 1_800_000_000_000;
  const dir = mkdtempSync(join(tmpdir(), "spawn-circle-attach-"));
  cleanup.push(() => rmSync(dir, { force: true, recursive: true }));
  const authority: EnrollmentAuthority<typeof alice, string | null> = {
    resolve: (subject, _action, id) => id === subject.installationId ? subject : null,
    verify: (intent, proof, originalCreate) => (proof === "independent-provider-receipt" || (proof !== null && proof === originalCreate))
      ? { ...wallet, createIntentId: proof === originalCreate ? originalCreate : null, proofRef: hash([intent.intentId, proof]) } : null,
  };
  const options = {
    chain: testNetwork === "eip155:8453" ? "0x2105" : "0x14a34", code: "0x6001", local: false,
    nextCall: () => {}, validResult: undefined as string | undefined,
  };
  const calls: string[] = [];
  const host: CircleAttachHost = {
    async listAgentWallets(scope, chain) {
      expect(chain).toBe(testNetwork === "eip155:8453" ? "BASE" : "BASE-SEPOLIA");
      expect(scope.accountRef).toBe(alice.accountRef);
      expect(scope.installationId).toBe(alice.installationId);
      return { data: { wallets: [{ type: options.local ? "local" : "agent", blockchain: chain, address: wallet.address }] } };
    },
    async rpc(n: AgentWalletNetwork, method: string, params: readonly unknown[]) {
      calls.push(method);
      expect(n).toBe(testNetwork);
      if (method === "eth_chainId") return options.chain;
      if (method === "eth_getBlockByNumber") {
        expect(params).toEqual(["finalized", false]);
        return { hash: blockHash };
      }
      if (method === "eth_getCode") { expect(params).toEqual([wallet.address, pin]); return options.code; }
      expect(method).toBe("eth_call");
      const [request, at] = params as [{ to: string; data: string }, unknown];
      expect(request.to).toBe(wallet.address);
      expect(at).toEqual(pin);
      const [digest, signature] = contract.decodeFunctionData("isValidSignature", request.data);
      const valid = recoverAddress(digest, signature) === computeAddress(signer.publicKey);
      options.nextCall();
      return options.validResult ?? contract.encodeFunctionResult("isValidSignature", [valid ? "0x1626ba7e" : "0xffffffff"]);
    },
  };
  function open(qualified = true) {
    const store = new SqliteWorkbenchStore(join(dir, "registry.db"), { room_ref: "wallets", project_ref: "integration" });
    cleanup.push(() => store.close());
    return new InstallationWalletEnrollments(store, authority, qualified ? host : undefined, () => now);
  }
  const registry = open(initiallyQualified);
  const id = randomUUID();
  const original = randomUUID();
  if (lostCreate) {
    const old = { ...alice, epoch: alice.epoch - 1 };
    registry.reserve(old, old.installationId, { network: testNetwork, intentId: original, mode: "create" });
    registry.claimCreate(old, original);
    registry.revoke(alice, original);
  }
  const req = { network: testNetwork, intentId: id, mode, wallet };
  const row = registry.reserve(alice, alice.installationId, req);
  let firstChallenge: ReturnType<typeof registry.circleAttachChallenge> | undefined;
  return {
    registry, original, row, open, options, id, calls, req,
    get challenge() { return firstChallenge ??= registry.circleAttachChallenge(alice, id); },
    advance: () => now += 300_001,
  };
}

it("recovers a fresh challenge from SQLite and binds the actual ERC-1271 call and independent inventory to one receive-only attachment", async () => {
  const f = fixture(), r = f.open();
  const c = r.circleAttachChallenge(alice, f.id);
  expect(c).toEqual(f.challenge);
  expect(c.message).toContain("Installation epoch: 7");
  expect(c.message).toContain(wallet.setId);
  expect(() => f.open(false).complete(alice, f.id, "independent-provider-receipt")).toThrow("OBSERVATION_REQUIRED");
  const sign = signatureFor(c.message);
  await expect(r.completeCircleAttach(alice, f.id, c.challengeId, sign, null)).rejects.toThrow("CONTROL_REQUIRED");
  expect(() => r.receiveAddress(alice, f.id)).toThrow("RECEIVE_DENIED");
  const saved = await r.completeCircleAttach(alice, f.id, c.challengeId, sign, "independent-provider-receipt");
  expect(saved.proofRef).toMatch(/^sha256:[\da-f]{64}$/);
  expect(saved.proofRef).not.toBe(hash([f.id, "independent-provider-receipt"]));
  expect(f.open().receiveAddress(alice, f.id)).toEqual({ network, address: wallet.address });
  const calls = f.calls.length;
  expect(await f.open().completeCircleAttach(alice, f.id, c.challengeId, sign, null)).toEqual(saved);
  expect(f.calls).toHaveLength(calls);
  expect(() => r.claimCreate(alice, f.id)).toThrow("CREATE_DENIED");
});

it("returns an already-bound circle attachment on a hostless retry", async () => {
  const f = fixture();
  const c = f.challenge;
  const saved = await f.registry.completeCircleAttach(alice, f.id, c.challengeId, signatureFor(c.message), "independent-provider-receipt");
  expect(saved.state).toBe("bound");
  const hostless = f.open(false);
  await expect(hostless.completeCircleAttach(alice, f.id, c.challengeId, signatureFor(c.message), null)).resolves.toEqual(saved);
});

it("rejects a signature for another intent, local wallets, the wrong chain, undeployed accounts and malformed ERC-1271 success", async () => {
  const f = fixture(), c = f.challenge;
  const complete = (message: string) => f.registry.completeCircleAttach(alice, f.id, c.challengeId, signatureFor(message), "independent-provider-receipt");
  await expect(complete(c.message.replace(f.id, randomUUID()))).rejects.toThrow("CONTRACT_CONTROL_REQUIRED");
  f.options.local = true;
  await expect(complete(c.message)).rejects.toThrow("AGENT_INVENTORY_REQUIRED");
  f.options.local = false; f.options.chain = "0x2105";
  await expect(complete(c.message)).rejects.toThrow("NETWORK_MISMATCH");
  f.options.chain = "0x14a34"; f.options.code = "0x";
  await expect(complete(c.message)).rejects.toThrow("DEPLOYED_CONTRACT_REQUIRED");
  f.options.code = "0x6001"; f.options.validResult = "0x1626ba7e";
  await expect(complete(c.message)).rejects.toThrow("CONTRACT_CONTROL_REQUIRED");
  expect(() => f.registry.receiveAddress(alice, f.id)).toThrow("RECEIVE_DENIED");
});

it("checks expiration and current installation authority again after contract validation", async () => {
  const f = fixture();
  const complete = (c: typeof f.challenge) => f.registry.completeCircleAttach(alice, f.id, c.challengeId, signatureFor(c.message), "independent-provider-receipt");
  f.options.nextCall = f.advance;
  await expect(complete(f.challenge)).rejects.toThrow("CHALLENGE_EXPIRED");
  const fresh = f.registry.circleAttachChallenge(alice, f.id);
  expect(fresh.challengeId).not.toBe(f.challenge.challengeId);
  await expect(complete(f.challenge)).rejects.toThrow("CHALLENGE_DENIED");
  f.options.nextCall = () => { f.open().revoke({ ...alice, epoch: 8 }, f.id); };
  await expect(complete(fresh)).rejects.toThrow("CHALLENGE_DENIED");
  expect(() => f.registry.receiveAddress(alice, f.id)).toThrow("RECEIVE_DENIED");
});

it("keeps an ambiguous original create pending even after the inventory and contract on Base confirm control", async () => {
  const f = fixture("eip155:8453", true);
  const sign = signatureFor(f.challenge.message);
  const complete = (proof: string) => f.registry.completeCircleAttach(alice, f.id, f.challenge.challengeId, sign, proof);
  await expect(complete("independent-provider-receipt")).rejects.toThrow("ORIGINAL_CREATE_REQUIRED");
  expect(() => f.registry.receiveAddress(alice, f.id)).toThrow("RECEIVE_DENIED");
  expect(f.registry.inspect(alice, f.original).proofRef).toBeNull();
  await expect(complete(f.original)).resolves.toMatchObject({ state: "bound", ...wallet });
  expect(f.registry.inspect(alice, f.original)).toMatchObject({ state: "revoked", walletId: wallet.walletId });
});

it("requires Circle control across registry connections before a verification host opens the database", async () => {
  const f = fixture(network, false, false);
  const shared = f.open(false);
  expect(shared.reserve(alice, alice.installationId, f.req)).toEqual(f.row);
  expect(shared.inspect(alice, f.id)).toMatchObject({ mode: "circle-attach", state: "reserved" });
  expect(() => shared.complete(alice, f.id, "independent-provider-receipt")).toThrow("OBSERVATION_REQUIRED");
  expect(() => shared.receiveAddress(alice, f.id)).toThrow("RECEIVE_DENIED");
  f.advance();
  expect(() => shared.complete(alice, f.id, "independent-provider-receipt")).toThrow("OBSERVATION_REQUIRED");

  const qualified = f.open();
  const challenge = qualified.circleAttachChallenge(alice, f.id);
  await expect(qualified.completeCircleAttach(alice, f.id, challenge.challengeId,
    signatureFor(challenge.message), "independent-provider-receipt")).resolves.toMatchObject({ state: "bound" });
  expect(f.open(false).receiveAddress(alice, f.id)).toEqual({ network, address: wallet.address });
});

it("preserves completion retries for an existing provider-verified binding when a host gains control verification", () => {
  const f = fixture(network, false, false, "attach");
  expect(() => f.open().circleAttachChallenge(alice, f.id)).toThrow("CHALLENGE_DENIED");
  const saved = f.registry.complete(alice, f.id, "independent-provider-receipt");
  const upgraded = f.open();
  expect(upgraded.complete(alice, f.id, "independent-provider-receipt")).toEqual(saved);
  expect(upgraded.receiveAddress(alice, f.id)).toEqual({ network, address: wallet.address });
  expect(() => upgraded.circleAttachChallenge(alice, f.id)).toThrow("CHALLENGE_DENIED");
});
