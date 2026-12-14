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
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(nonce) &&
      /[^\p{White_Space}\u2800\u115f\u3164\uffa0]/u.test(nonce) &&
      !/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800\u115f\u3164\uffa0\u2028\u2029]/u.test(nonce) &&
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

function ownData(value: unknown, key: string): { ok: true; value: unknown } | { ok: false } {
  const rec = object(value);
  if (!rec) return { ok: false };
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(rec, key);
  } catch {
    return { ok: false };
  }
  if (!desc || !desc.enumerable || !("value" in desc)) return { ok: false };
  return { ok: true, value: desc.value };
}

/** Use a read-only ERC-1271 call for a deployed smart account. Never execute a
 * transaction or accept a bare EOA signature for an Agent CLI smart account. */
export async function observeCircleAttach(host: CircleAttachHost, row: WalletEnrollment, challenge: AttachChallenge, signature: string) {
  check(typeof signature === "string" && signature.length <= 16386 && /^0x(?:[0-9a-fA-F]{2})+$/.test(signature), "WALLET_SIGNATURE_INVALID");
  const networkProp = ownData(row, "network");
  const network = networkProp.ok ? networkProp.value : undefined;
  check(network === "eip155:8453" || network === "eip155:84532", "WALLET_NETWORK_MISMATCH");
  const addressProp = ownData(row, "address");
  const address = addressProp.ok && typeof addressProp.value === "string" ? addressProp.value : null;
  check(address !== null && /^0x[0-9a-fA-F]{40}$/.test(address) && !/^0x0{40}$/.test(address), "WALLET_AGENT_INVENTORY_REQUIRED");
  const readRow = (key: keyof WalletEnrollment) => {
    const prop = ownData(row, key);
    check(prop.ok, "WALLET_AGENT_INVENTORY_REQUIRED");
    return prop.value;
  };
  const snapshotRow: Readonly<WalletEnrollment> = Object.freeze({
    intentId: readRow("intentId") as WalletEnrollment["intentId"],
    ownerId: readRow("ownerId") as WalletEnrollment["ownerId"],
    installationId: readRow("installationId") as WalletEnrollment["installationId"],
    hostId: readRow("hostId") as WalletEnrollment["hostId"],
    epoch: readRow("epoch") as WalletEnrollment["epoch"],
    accountRef: readRow("accountRef") as WalletEnrollment["accountRef"],
    network,
    mode: readRow("mode") as WalletEnrollment["mode"],
    state: readRow("state") as WalletEnrollment["state"],
    setId: readRow("setId") as WalletEnrollment["setId"],
    walletId: readRow("walletId") as WalletEnrollment["walletId"],
    address,
    proofRef: readRow("proofRef") as WalletEnrollment["proofRef"],
    createDispatched: readRow("createDispatched") as WalletEnrollment["createDispatched"],
  });
  const snapshotChallenge: Readonly<AttachChallenge> = Object.freeze({
    nonce: ownChallengeField(challenge, "nonce") as string,
    expires: ownChallengeField(challenge, "expires") as number,
  });
  const digest = hashMessage(attachMessage(snapshotRow, snapshotChallenge));

  const chain: CircleChain = snapshotRow.network === "eip155:8453" ? "BASE" : "BASE-SEPOLIA";
  const inventory = await host.listAgentWallets(snapshotRow, chain);
  const dataProp = ownData(inventory, "data");
  const walletsProp = dataProp.ok ? ownData(dataProp.value, "wallets") : { ok: false as const };
  const wallets = walletsProp.ok ? walletsProp.value : undefined;
  check(Array.isArray(wallets) && wallets.filter(value => {
    const typeProp = ownData(value, "type");
    const chainProp = ownData(value, "blockchain");
    const addrProp = ownData(value, "address");
    return typeProp.ok && typeProp.value === "agent" &&
      chainProp.ok && chainProp.value === chain &&
      addrProp.ok && typeof addrProp.value === "string" &&
      /^0x[0-9a-fA-F]{40}$/.test(addrProp.value) &&
      addrProp.value.toLowerCase() === snapshotRow.address;
  }).length === 1, "WALLET_AGENT_INVENTORY_REQUIRED");

  const rpc = (method: string, params: readonly unknown[]) => host.rpc(snapshotRow.network, method, params);
  check(await rpc("eth_chainId", []) === (chain === "BASE" ? "0x2105" : "0x14a34"), "WALLET_NETWORK_MISMATCH");
  const block = await rpc("eth_getBlockByNumber", ["finalized", false]);
  const blockHashProp = ownData(block, "hash");
  const blockHash = blockHashProp.ok ? blockHashProp.value : undefined;
  check(typeof blockHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(blockHash) && !/^0x0{64}$/.test(blockHash), "WALLET_FINALIZED_BLOCK_REQUIRED");
  const at = { blockHash, requireCanonical: true };
  const code = await rpc("eth_getCode", [snapshotRow.address, at]);
  check(typeof code === "string" && /^0x(?:[0-9a-fA-F]{2})+$/.test(code), "WALLET_DEPLOYED_CONTRACT_REQUIRED");
  const data = signatureContract.encodeFunctionData("isValidSignature", [digest, signature]);
  const verified = await rpc("eth_call", [{ to: snapshotRow.address, data }, at]);
  check(typeof verified === "string" && verified.toLowerCase() === validReturn, "WALLET_CONTRACT_CONTROL_REQUIRED");
  return hash({ format: "spawn.circle-agent-receive-control.v1", network: snapshotRow.network, address: snapshotRow.address,
    digest, signature: signature.toLowerCase(), blockHash: blockHash.toLowerCase() });
}
