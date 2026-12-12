import { describe, expect, it } from 'vitest';
import { Keypair, type Transaction } from '@solana/web3.js';
import { createFrontendWalletBridge, type BackendLaunchEnvelope, type FrontendWalletOptions } from '../src/frontend.js';
import { createWalletBridge } from '../src/wallet.js';
import { prepareLaunch } from '../src/launch.js';
import { LaunchError } from '../src/metadata.js';
import type { PreparedLaunch, WalletAdapter } from '../src/types.js';
import { input, rpc, clock } from './fixtures.js';

const walletKey = Keypair.fromSeed(new Uint8Array(32).fill(41));
const otherWalletKey = Keypair.fromSeed(new Uint8Array(32).fill(43));
const mintKey = Keypair.fromSeed(new Uint8Array(32).fill(47));

async function makeFixture() {
  const launch = await prepareLaunch(
    { ...input, wallet_public_key: walletKey.publicKey.toBase58(), mint_address: mintKey.publicKey.toBase58() },
    rpc(),
    clock,
  );
  const events: string[] = [];
  const envelope: BackendLaunchEnvelope = {
    intent_id: launch.intent_id,
    agent_id: launch.agent_id,
    agent_version: launch.agent_version,
    state: 'awaiting_wallet',
    expected_wallet_public_key: launch.wallet_public_key,
    network: launch.network,
    parameters_hash: launch.parameters_hash,
    prepared_launch: launch,
  };
  const walletAdapter: WalletAdapter = {
    public_key: launch.wallet_public_key,
    supported_networks: ['devnet'],
    signTransaction: async (tx) => {
      events.push('wallet');
      tx.partialSign(walletKey);
      return tx;
    },
  };
  const options: FrontendWalletOptions = {
    wallet: walletAdapter,
    rpc: rpc(),
    clock,
    resolveMintSigner: async () => ({
      public_key: launch.mint_address,
      partialSign: async (tx) => {
        events.push('mint');
        tx.partialSign(mintKey);
        return tx;
      },
    }),
    confirmReview: async () => {
      events.push('review');
      return true;
    },
    recordSigned: async () => {
      events.push('record');
    },
    submitSigned: async (submission) => {
      events.push('submit');
      return submission.signature;
    },
  };
  return { launch, envelope, events, options, walletAdapter };
}

describe('wallet and frontend bridge single-read and handle-coherence guards', () => {
  it('createFrontendWalletBridge binds the constructed wallet reference so mutating options.wallet cannot bypass pre-review checks', async () => {
    const f = await makeFixture();
    // Start with a mismatched wallet bound into the bridge at construction.
    f.options.wallet = {
      public_key: otherWalletKey.publicKey.toBase58(),
      supported_networks: ['devnet'],
      signTransaction: async (tx) => {
        f.events.push('wrong-wallet');
        tx.partialSign(otherWalletKey);
        return tx;
      },
    };
    const bridge = createFrontendWalletBridge(f.options);
    // Later replacing options.wallet with a matching adapter must NOT trick reviewAndSubmit
    // into running review/mint against the mismatched wallet bound inside createWalletBridge.
    f.options.wallet = f.walletAdapter;
    await expect(bridge.reviewAndSubmit(f.envelope)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'CONNECTED_WALLET_MISMATCH',
    });
    expect(f.events).toEqual([]);
  });

  it('createFrontendWalletBridge.availability and reviewAndSubmit read wallet metadata once and reject arrays or revoked proxies cleanly', async () => {
    const f = await makeFixture();
    let pkReads = 0;
    let netReads = 0;
    const flakyWallet = {
      signTransaction: f.walletAdapter.signTransaction,
      get public_key() {
        pkReads += 1;
        return pkReads === 1 ? f.launch.wallet_public_key : (null as unknown as string);
      },
      get supported_networks() {
        netReads += 1;
        return netReads === 1 ? (['devnet'] as const) : (null as unknown as readonly ('mainnet-beta' | 'devnet')[]);
      },
    } as unknown as WalletAdapter;

    // Single read in availability() must succeed without triggering a second read into null.
    const availBridge = createFrontendWalletBridge({ ...f.options, wallet: flakyWallet });
    expect(availBridge.availability()).toEqual({ available: true });
    expect(pkReads).toBe(1);
    expect(netReads).toBe(1);

    // Single read in reviewAndSubmit() must not crash with raw TypeError on supported_networks.includes.
    let reviewNetReads = 0;
    const oneShotReviewWallet = {
      public_key: f.launch.wallet_public_key,
      signTransaction: f.walletAdapter.signTransaction,
      get supported_networks() {
        reviewNetReads += 1;
        return reviewNetReads === 1 ? (['mainnet-beta'] as const) : (null as unknown as readonly ('mainnet-beta' | 'devnet')[]);
      },
    } as unknown as WalletAdapter;
    const reviewBridge = createFrontendWalletBridge({ ...f.options, wallet: oneShotReviewWallet });
    await expect(reviewBridge.reviewAndSubmit(f.envelope)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'UNSUPPORTED_WALLET_NETWORK',
    });
    expect(reviewNetReads).toBe(1);

    // Array-shaped wallet and revoked Proxy wallet must report unavailable, not true or raw TypeError.
    const arrayWallet = Object.assign([], {
      public_key: f.launch.wallet_public_key,
      supported_networks: ['devnet'],
      signTransaction: f.walletAdapter.signTransaction,
    }) as unknown as WalletAdapter;
    expect(createFrontendWalletBridge({ ...f.options, wallet: arrayWallet }).availability().available).toBe(false);

    const { proxy: revokedWallet, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(createFrontendWalletBridge({ ...f.options, wallet: revokedWallet as unknown as WalletAdapter }).availability().available).toBe(false);
  });

  it('createWalletBridge reads options.launch once so a mutating launch getter cannot swap launches after object validation', async () => {
    const f = await makeFixture();
    let launchReads = 0;
    const bridge = createWalletBridge(f.walletAdapter, rpc(), clock);
    const options = {
      get launch(): PreparedLaunch {
        launchReads += 1;
        return launchReads === 1 ? f.launch : (null as unknown as PreparedLaunch);
      },
      approval: {
        intent_id: f.launch.intent_id,
        message_hash: f.launch.message_hash,
        user_approved: true as const,
      },
      mint_signer: {
        public_key: f.launch.mint_address,
        partialSign: async (tx: Transaction) => {
          tx.partialSign(mintKey);
          return tx;
        },
      },
      recordSigned: async () => {},
      submitSigned: async (s: { signature: string }) => s.signature,
    };

    const result = await bridge.executeReviewedLaunch(options);
    expect(result.status).toBe('submitted');
    expect(launchReads).toBe(1);
  });

  it('createWalletBridge normalizeTransaction reads serialize once and fails closed with LaunchError on throwing-getter or revoked transactions', async () => {
    const f = await makeFixture();
    const bridge = createWalletBridge(f.walletAdapter, rpc(), clock);
    const throwingTx = Object.defineProperty({}, 'serializeMessage', {
      enumerable: true,
      get() {
        throw new TypeError('revoked or unavailable transaction getter');
      },
    });

    await expect(
      bridge.executeReviewedLaunch({
        launch: f.launch,
        approval: {
          intent_id: f.launch.intent_id,
          message_hash: f.launch.message_hash,
          user_approved: true,
        },
        mint_signer: {
          public_key: f.launch.mint_address,
          partialSign: async () => throwingTx as unknown as Transaction,
        },
        recordSigned: async () => {},
        submitSigned: async (s) => s.signature,
      }),
    ).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_CLIENT_MINT_SIGNATURE',
    });

    // Also verify serialize getter on a cross-realm transaction duck-type is read once.
    const f2 = await makeFixture();
    const bridge2 = createWalletBridge(f2.walletAdapter, rpc(), clock);
    let serializeReads = 0;
    const result = await bridge2.executeReviewedLaunch({
      launch: f2.launch,
      approval: {
        intent_id: f2.launch.intent_id,
        message_hash: f2.launch.message_hash,
        user_approved: true,
      },
      mint_signer: {
        public_key: f2.launch.mint_address,
        partialSign: async (tx) => {
          tx.partialSign(mintKey);
          const rawBytes = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
          return {
            serializeMessage: () => tx.serializeMessage(),
            verifySignatures: (requireAll?: boolean) => tx.verifySignatures(requireAll),
            signatures: tx.signatures,
            get serialize() {
              serializeReads += 1;
              if (serializeReads > 1) return null;
              return () => rawBytes;
            },
          } as unknown as Transaction;
        },
      },
      recordSigned: async () => {},
      submitSigned: async (s) => s.signature,
    });
    expect(result.status).toBe('submitted');
    expect(serializeReads).toBe(1);
  });
});
