import { hashMessage, Interface } from "ethers";
import { hash, require as check } from "../core/offline-conversation.mjs";
import type { WalletEnrollment } from "./installation-wallet-enrollment";

type CircleChain = "BASE" | "BASE-SEPOLIA";
const signatureContract = new Interface(["function isValidSignature(bytes32 digest,bytes signature) view returns (bytes4)"]);
const validReturn = signatureContract.encodeFunctionResult("isValidSignature", ["0x1626ba7e"]);

export interface CircleAttachHost {
  /** Trusted enrolled host. Execute wallet list --type agent --chain CHAIN --output json
   * under the session bound to this installation. Supply the parsed CLI result. */
  listAgentWallets(scope: Readonly<WalletEnrollment>, chain: CircleChain): Promise<unknown>;
  /** Operator-selected node for the requested chain. Return the JSON-RPC result or throw. */
  rpc(network: WalletEnrollment["network"], method: string, params: readonly unknown[]): Promise<unknown>;
}

function ownChallengeField(challenge: unknown, key: "nonce" | "expires"): unknown {
  check(challenge !== null && typeof challenge === "object", "WALLET_CHALLENGE_INVALID");
  let desc: PropertyDescriptor | undefined;
  try { desc = Object.getOwnPropertyDescriptor(challenge, key); }
  catch { check(false, "WALLET_CHALLENGE_INVALID"); }
  check(desc && desc.enumerable && "value" in desc, "WALLET_CHALLENGE_INVALID");
  return desc.value;
}

export type AttachChallenge = { nonce: string; expires: number };
export function attachMessage(row: WalletEnrollment, challenge: AttachChallenge) {
  const nonce = ownChallengeField(challenge, "nonce");
  const expires = ownChallengeField(challenge, "expires");
  check(
    typeof nonce === "string" &&
      nonce.length > 0 &&
      !/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(nonce) &&
      typeof expires === "number" &&
      Number.isSafeInteger(expires) &&
      expires > 0 &&
      expires <= 8.64e15,
    "WALLET_CHALLENGE_INVALID",
  );
  return [
    "SPAWN agent wallet receiving address verification v1",
    "Confirm control of this address for receiving. This signature grants no spending authority.",
    "Owner: " + row.ownerId, "Installation: " + row.installationId, "Host: " + row.hostId,
    "Installation epoch: " + row.epoch, "Provider account: " + row.accountRef,
    "Network: " + row.network, "Wallet set: " + row.setId, "Wallet ID: " + row.walletId,
    "Address: " + row.address, "Enrollment: " + row.intentId,
    "Challenge: " + nonce, "Expires: " + new Date(expires).toISOString(),
  ].join("\n");
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Use a read-only ERC-1271 call for a deployed smart account. Never execute a
 * transaction or accept a bare EOA signature for an Agent CLI smart account. */
export async function observeCircleAttach(host: CircleAttachHost, row: WalletEnrollment, challenge: AttachChallenge, signature: string) {
  check(typeof signature === "string" && signature.length <= 16386 && /^0x(?:[0-9a-fA-F]{2})+$/.test(signature), "WALLET_SIGNATURE_INVALID");
  check(row.network === "eip155:8453" || row.network === "eip155:84532", "WALLET_NETWORK_MISMATCH");
  const chain = row.network === "eip155:8453" ? "BASE" : "BASE-SEPOLIA";
  const inventory = object(await host.listAgentWallets(Object.freeze({ ...row }), chain));
  const wallets = object(inventory?.data)?.wallets;
  check(Array.isArray(wallets) && wallets.filter(value => {
    const wallet = object(value);
    return wallet?.type === "agent" && wallet.blockchain === chain && typeof wallet.address === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(wallet.address) && wallet.address.toLowerCase() === row.address;
  }).length === 1, "WALLET_AGENT_INVENTORY_REQUIRED");

  const rpc = (method: string, params: readonly unknown[]) => host.rpc(row.network, method, params);
  check(await rpc("eth_chainId", []) === (chain === "BASE" ? "0x2105" : "0x14a34"), "WALLET_NETWORK_MISMATCH");
  const block = object(await rpc("eth_getBlockByNumber", ["finalized", false]));
  check(typeof block?.hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(block.hash) && !/^0x0{64}$/.test(block.hash), "WALLET_FINALIZED_BLOCK_REQUIRED");
  const at = { blockHash: block.hash, requireCanonical: true };
  const code = await rpc("eth_getCode", [row.address, at]);
  check(typeof code === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(code), "WALLET_DEPLOYED_CONTRACT_REQUIRED");
  const digest = hashMessage(attachMessage(row, challenge));
  const data = signatureContract.encodeFunctionData("isValidSignature", [digest, signature]);
  const verified = await rpc("eth_call", [{ to: row.address, data }, at]);
  check(typeof verified === "string" && verified.toLowerCase() === validReturn, "WALLET_CONTRACT_CONTROL_REQUIRED");
  return hash({ format: "spawn.circle-agent-receive-control.v1", network: row.network, address: row.address,
    digest, signature: signature.toLowerCase(), blockHash: block.hash.toLowerCase() });
}
