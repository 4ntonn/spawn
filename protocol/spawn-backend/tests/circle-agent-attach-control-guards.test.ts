import { hashMessage, Interface } from "ethers";
import { expect, it } from "vitest";
import { hash } from "../src/core/offline-conversation.mjs";
import { attachMessage, observeCircleAttach, type CircleAttachHost } from "../src/external-work/circle-agent-attach-control";
import type { WalletEnrollment } from "../src/external-work/installation-wallet-enrollment";

const baseRow: WalletEnrollment = {
  intentId: "11111111-1111-4111-8111-111111111111",
  ownerId: "owner-1",
  installationId: "install-1",
  hostId: "host-1",
  accountRef: "provider-user-1",
  epoch: 1,
  network: "eip155:84532",
  mode: "circle-attach",
  state: "reserved",
  address: "0x" + "a1".repeat(20),
  walletId: "wallet-1",
  setId: "set-1",
  proofRef: null,
  createDispatched: 0,
};

const validChallenge = { nonce: "nonce-abc", expires: 1_800_000_300_000 };
const validSig = "0x" + "ab".repeat(65);

it("rejects unsupported row.network values with WALLET_NETWORK_MISMATCH before calling host", async () => {
  let hostCalled = false;
  const host: CircleAttachHost = {
    async listAgentWallets() {
      hostCalled = true;
      return {};
    },
    async rpc() {
      hostCalled = true;
      return "0x14a34";
    },
  };
  const invalidRow = { ...baseRow, network: "eip155:1" } as unknown as WalletEnrollment;
  await expect(observeCircleAttach(host, invalidRow, validChallenge, validSig)).rejects.toThrow("WALLET_NETWORK_MISMATCH");
  expect(hostCalled).toBe(false);
});

it("rejects invalid challenge expires and newline-injected nonces with WALLET_CHALLENGE_INVALID instead of RangeError", () => {
  expect(() => attachMessage(baseRow, { nonce: "ok", expires: Number.NaN })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok", expires: Number.POSITIVE_INFINITY })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok", expires: 9e15 })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok", expires: 0 })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "", expires: validChallenge.expires })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok\nAddress: 0x00", expires: validChallenge.expires })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok\u2028Address: 0x00", expires: validChallenge.expires })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok\u2029Address: 0x00", expires: validChallenge.expires })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok\u0085Address: 0x00", expires: validChallenge.expires })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok\u000bAddress: 0x00", expires: validChallenge.expires })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(() => attachMessage(baseRow, { nonce: "ok\x7fAddress: 0x00", expires: validChallenge.expires })).toThrow("WALLET_CHALLENGE_INVALID");
  expect(attachMessage(baseRow, validChallenge)).toContain("Challenge: nonce-abc\nExpires: ");
});

it("snapshots challenge nonce and expires once via own data properties to prevent getter TOCTOU injection", () => {
  let nonceReads = 0;
  const mutatingNonce = { expires: validChallenge.expires } as { nonce: string; expires: number };
  Object.defineProperty(mutatingNonce, "nonce", {
    enumerable: true,
    get() {
      return ++nonceReads <= 3 ? "nonce-ok" : "nonce-ok\nAddress: 0x00";
    },
  });
  expect(() => attachMessage(baseRow, mutatingNonce)).toThrow("WALLET_CHALLENGE_INVALID");
  expect(nonceReads).toBe(0);

  let expiresReads = 0;
  const mutatingExpires = { nonce: "nonce-ok" } as { nonce: string; expires: number };
  Object.defineProperty(mutatingExpires, "expires", {
    enumerable: true,
    get() {
      return ++expiresReads <= 3 ? validChallenge.expires : Number.NaN;
    },
  });
  expect(() => attachMessage(baseRow, mutatingExpires)).toThrow("WALLET_CHALLENGE_INVALID");
  expect(expiresReads).toBe(0);

  const inheritedChallenge = Object.assign(
    Object.create({ nonce: "nonce-ok" }),
    { expires: validChallenge.expires },
  ) as { nonce: string; expires: number };
  expect(() => attachMessage(baseRow, inheritedChallenge)).toThrow("WALLET_CHALLENGE_INVALID");
});

it("snapshots finalized block.hash and inventory wallet fields once via own data descriptors", async () => {
  const validHash = "0x" + "11".repeat(32);
  let blockHashReads = 0;
  const mutatingBlock = {};
  Object.defineProperty(mutatingBlock, "hash", {
    enumerable: true,
    get() {
      return ++blockHashReads <= 3 ? validHash : "0x" + "00".repeat(32);
    },
  });

  const hostWithMutatingBlock: CircleAttachHost = {
    async listAgentWallets() {
      return { data: { wallets: [{ type: "agent", blockchain: "BASE-SEPOLIA", address: baseRow.address }] } };
    },
    async rpc(_network, method) {
      if (method === "eth_chainId") return "0x14a34";
      if (method === "eth_getBlockByNumber") return mutatingBlock;
      if (method === "eth_getCode") return "0x6001";
      if (method === "eth_call") return "0x1626ba7e" + "0".repeat(56);
      throw new Error("unexpected method " + method);
    },
  };
  await expect(observeCircleAttach(hostWithMutatingBlock, baseRow, validChallenge, validSig))
    .rejects.toThrow("WALLET_FINALIZED_BLOCK_REQUIRED");
  expect(blockHashReads).toBe(0);

  let walletAddrReads = 0;
  const mutatingWallet = { type: "agent", blockchain: "BASE-SEPOLIA" };
  Object.defineProperty(mutatingWallet, "address", {
    enumerable: true,
    get() {
      return ++walletAddrReads <= 2 ? "0x" + "22".repeat(20) : baseRow.address;
    },
  });
  const hostWithMutatingWallet: CircleAttachHost = {
    async listAgentWallets() {
      return { data: { wallets: [mutatingWallet] } };
    },
    async rpc(_network, method) {
      if (method === "eth_chainId") return "0x14a34";
      if (method === "eth_getBlockByNumber") return { hash: validHash };
      if (method === "eth_getCode") return "0x6001";
      if (method === "eth_call") return "0x1626ba7e" + "0".repeat(56);
      throw new Error("unexpected method " + method);
    },
  };
  await expect(observeCircleAttach(hostWithMutatingWallet, baseRow, validChallenge, validSig))
    .rejects.toThrow("WALLET_AGENT_INVENTORY_REQUIRED");
  expect(walletAddrReads).toBe(0);
});

it("captures one immutable enrollment and challenge at entry so mid-flight mutations cannot split scope, message, and evidence", async () => {
  const validHash = "0x" + "11".repeat(32);
  const mutableRow: WalletEnrollment = { ...baseRow };
  const mutableChallenge = { ...validChallenge };
  const expectedDigest = hashMessage(attachMessage(baseRow, validChallenge));
  const sigIface = new Interface(["function isValidSignature(bytes32 digest,bytes signature) view returns (bytes4)"]);
  let seenScope: Readonly<WalletEnrollment> | undefined;
  let seenCallData: string | undefined;

  const host: CircleAttachHost = {
    async listAgentWallets(scope) {
      seenScope = scope;
      // Mutate caller's row and challenge mid-flight before RPC calls complete.
      mutableRow.ownerId = "attacker-owner";
      mutableRow.installationId = "attacker-install";
      mutableRow.address = "0x" + "ff".repeat(20);
      mutableChallenge.nonce = "attacker-nonce";
      return { data: { wallets: [{ type: "agent", blockchain: "BASE-SEPOLIA", address: baseRow.address }] } };
    },
    async rpc(_network, method, params) {
      if (method === "eth_chainId") return "0x14a34";
      if (method === "eth_getBlockByNumber") return { hash: validHash };
      if (method === "eth_getCode") return "0x6001";
      if (method === "eth_call") {
        seenCallData = (params[0] as { data: string }).data;
        return "0x1626ba7e" + "0".repeat(56);
      }
      throw new Error("unexpected method " + method);
    },
  };

  const controlRef = await observeCircleAttach(host, mutableRow, mutableChallenge, validSig);
  expect(seenScope).toEqual(baseRow);
  expect(Object.isFrozen(seenScope)).toBe(true);
  expect(seenCallData).toBe(sigIface.encodeFunctionData("isValidSignature", [expectedDigest, validSig]));
  expect(controlRef).toBe(hash({
    format: "spawn.circle-agent-receive-control.v1",
    network: baseRow.network,
    address: baseRow.address,
    digest: expectedDigest,
    signature: validSig.toLowerCase(),
    blockHash: validHash.toLowerCase(),
  }));
});

it("rejects blank-rendering and bidi/format-spoofed challenge nonces", () => {
  // The nonce is rendered in the message a wallet signs: a blank-only nonce
  // shows an empty Challenge line, and an embedded bidi override / format
  // character makes the displayed challenge differ from the signed bytes.
  for (const nonce of [
    "\u200b", "\u2800", "\uFFF9", "\u{13430}", " \u200b ",
    "nonce\u202eabc", "nonce\u2066abc", "nonce\u061cabc",
    "nonce\u200eabc", "nonce\ufeffabc", "nonce\ud800abc",
  ]) {
    expect(() => attachMessage(baseRow, { nonce, expires: validChallenge.expires }))
      .toThrow("WALLET_CHALLENGE_INVALID");
  }
  expect(attachMessage(baseRow, validChallenge)).toContain("Challenge: nonce-abc\nExpires: ");
});
