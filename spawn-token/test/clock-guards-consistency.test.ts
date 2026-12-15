import { describe, expect, it } from 'vitest';
import { Keypair } from '@solana/web3.js';
import { createFrontendWalletBridge, type BackendLaunchEnvelope, type FrontendWalletOptions } from '../src/frontend.js';
import { createWalletBridge } from '../src/wallet.js';
import { prepareLaunch } from '../src/launch.js';
import type { Clock } from '../src/types.js';
import { input, rpc, clock, now } from './fixtures.js';

// Explicitly public synthetic fixture vectors. No user wallet/mint/network involved.
const walletKey = Keypair.fromSeed(new Uint8Array(32).fill(17));
const mintKey = Keypair.fromSeed(new Uint8Array(32).fill(19));

async function makePrepared() {
  const launch = await prepareLaunch(
    { ...input, wallet_public_key: walletKey.publicKey.toBase58(), mint_address: mintKey.publicKey.toBase58() },
    rpc(),
    clock,
  );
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
  return { launch, envelope };
}

function makeFrontendOptions(launch: Awaited<ReturnType<typeof makePrepared>>['launch'], bridgeClock: unknown, events: string[]): FrontendWalletOptions {
  return {
    wallet: {
      public_key: launch.wallet_public_key,
      supported_networks: ['devnet'],
      signTransaction: async (tx) => {
        events.push('wallet');
        tx.partialSign(walletKey);
        return tx;
      },
    },
    rpc: rpc(),
    clock: bridgeClock as Clock,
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
}

describe('spawn-token clock guard consistency across frontend, wallet, and launch', () => {
  it('frontend: snapshots clock.now and reading.getTime on a single read so mutating getters do not throw raw TypeError', async () => {
    const { launch, envelope } = await makePrepared();
    const events: string[] = [];
    let nowArmed = true;
    let nowGetterReads = 0;
    let getTimeGetterReads = 0;
    let getTimeCalls = 0;
    const oneShotClock = {
      get now() {
        nowGetterReads += 1;
        if (!nowArmed) return 42 as unknown as () => Date;
        nowArmed = false;
        return () => {
          nowArmed = true;
          let timeArmed = true;
          return {
            get getTime() {
              getTimeGetterReads += 1;
              if (!timeArmed) return 42;
              timeArmed = false;
              return () => {
                getTimeCalls += 1;
                return Date.parse(launch.quote.quoted_at) + 1000;
              };
            },
          };
        };
      },
    } as unknown as Clock;

    const result = await createFrontendWalletBridge(makeFrontendOptions(launch, oneShotClock, events)).reviewAndSubmit(envelope);
    expect(result.outcome).toBe('submitted');
    expect(events).toEqual(['review', 'mint', 'wallet', 'record', 'submit']);
    // 1 read in frontend reviewAndSubmit + 4 reads in wallet bridge freshness checks.
    expect(nowGetterReads).toBe(5);
    expect(getTimeGetterReads).toBe(5);
    expect(getTimeCalls).toBe(5);
  });

  it('frontend: rejects array-backed clock and reading with INVALID_QUOTE_CLOCK before review', async () => {
    const { launch, envelope } = await makePrepared();
    const validMs = Date.parse(now);
    const badClocks: unknown[] = [
      Object.assign([], { now: () => new Date(validMs) }),
      { now: () => Object.assign([], { getTime: () => validMs }) },
    ];
    for (const badClock of badClocks) {
      const events: string[] = [];
      await expect(
        createFrontendWalletBridge(makeFrontendOptions(launch, badClock, events)).reviewAndSubmit(envelope),
      ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_QUOTE_CLOCK' });
      expect(events).toEqual([]);
    }
  });

  it.each([1e20, -1e20, 8.64e15 + 1, -(8.64e15 + 1)])(
    'frontend & wallet: reject out-of-Date-range finite timestamp %s with INVALID_QUOTE_CLOCK (not EXPIRED_OR_STALE_QUOTE)',
    async (outOfRangeMs) => {
      const { launch, envelope } = await makePrepared();
      const badClock = { now: () => ({ getTime: () => outOfRangeMs }) as Date };
      const frontendEvents: string[] = [];
      await expect(
        createFrontendWalletBridge(makeFrontendOptions(launch, badClock, frontendEvents)).reviewAndSubmit(envelope),
      ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_QUOTE_CLOCK' });
      expect(frontendEvents).toEqual([]);

      const walletEvents: string[] = [];
      const walletBridge = createWalletBridge(
        {
          public_key: launch.wallet_public_key,
          supported_networks: ['devnet'],
          signTransaction: async (tx) => {
            walletEvents.push('wallet');
            tx.partialSign(walletKey);
            return tx;
          },
        },
        rpc(),
        badClock,
      );
      await expect(
        walletBridge.executeReviewedLaunch({
          launch,
          approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true },
          mint_signer: {
            public_key: launch.mint_address,
            partialSign: async (tx) => {
              walletEvents.push('mint');
              tx.partialSign(mintKey);
              return tx;
            },
          },
          recordSigned: async () => {
            walletEvents.push('record');
          },
          submitSigned: async (s) => s.signature,
        }),
      ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_QUOTE_CLOCK' });
      expect(walletEvents).toEqual([]);
    },
  );

  it('frontend: snapshots options.clock at construction so mutating options.clock later cannot desync or throw TypeError', async () => {
    const { launch, envelope } = await makePrepared();
    const events: string[] = [];
    const options = makeFrontendOptions(launch, clock, events);
    const bridge = createFrontendWalletBridge(options);
    // Replace options.clock after construction with a broken clock.
    options.clock = null as unknown as Clock;
    const result = await bridge.reviewAndSubmit(envelope);
    expect(result.outcome).toBe('submitted');
    expect(events).toEqual(['review', 'mint', 'wallet', 'record', 'submit']);
  });

  it('frontend & wallet: a clock whose now throws is INVALID_QUOTE_CLOCK, not the raw throw', async () => {
    const { launch, envelope } = await makePrepared();
    const badClock = { now: () => { throw new TypeError('clock exploded'); } };
    const frontendEvents: string[] = [];
    await expect(
      createFrontendWalletBridge(makeFrontendOptions(launch, badClock, frontendEvents)).reviewAndSubmit(envelope),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_QUOTE_CLOCK' });
    expect(frontendEvents).toEqual([]);

    const walletEvents: string[] = [];
    const walletBridge = createWalletBridge(
      {
        public_key: launch.wallet_public_key,
        supported_networks: ['devnet'],
        signTransaction: async (tx) => {
          walletEvents.push('wallet');
          tx.partialSign(walletKey);
          return tx;
        },
      },
      rpc(),
      badClock as unknown as Clock,
    );
    await expect(
      walletBridge.executeReviewedLaunch({
        launch,
        approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true },
        mint_signer: {
          public_key: launch.mint_address,
          partialSign: async (tx) => {
            walletEvents.push('mint');
            tx.partialSign(mintKey);
            return tx;
          },
        },
        recordSigned: async () => {
          walletEvents.push('record');
        },
        submitSigned: async (s) => s.signature,
      }),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_QUOTE_CLOCK' });
    expect(walletEvents).toEqual([]);
  });

  it('prepareLaunch: rejects array-backed clock and reading with INVALID_QUOTE_CLOCK before any RPC read', async () => {
    const validMs = Date.parse(now);
    const badClocks: unknown[] = [
      Object.assign([], { now: () => new Date(validMs) }),
      { now: () => Object.assign([], { getTime: () => validMs, toISOString: () => now }) },
    ];
    for (const badClock of badClocks) {
      let rpcCalls = 0;
      const guardedRpc = rpc({
        getGenesisHash: async () => {
          rpcCalls += 1;
          return input.expected_genesis_hash;
        },
      });
      await expect(
        prepareLaunch(input, guardedRpc, badClock as Clock),
      ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_QUOTE_CLOCK' });
      expect(rpcCalls).toBe(0);
    }
  });
});
