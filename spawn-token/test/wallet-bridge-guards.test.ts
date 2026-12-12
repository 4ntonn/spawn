import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import { Keypair, type Transaction } from '@solana/web3.js';
import { createWalletBridge } from '../src/wallet.js';
import { prepareLaunch } from '../src/launch.js';
import type { Clock, WalletAdapter } from '../src/types.js';
import { input, rpc, clock, now } from './fixtures.js';

// Public synthetic fixture keypairs; no live wallet, mint, or network involved.
const walletKey = Keypair.fromSeed(new Uint8Array(32).fill(21));
const mintKey = Keypair.fromSeed(new Uint8Array(32).fill(23));

async function makeLaunch() {
  return prepareLaunch(
    { ...input, wallet_public_key: walletKey.publicKey.toBase58(), mint_address: mintKey.publicKey.toBase58() },
    rpc(),
    clock,
  );
}

describe('wallet bridge input snapshotting and malformed boundary guards', () => {
  it('snapshots callbacks, signers, and AbortSignal before awaits so post-call mutation cannot swap them', async () => {
    const launch = await makeLaunch();
    const events: string[] = [];
    const controller = new AbortController();

    const walletAdapter: WalletAdapter = {
      public_key: launch.wallet_public_key,
      supported_networks: ['devnet'],
      signTransaction: async (tx) => {
        events.push('original-wallet');
        tx.partialSign(walletKey);
        return tx;
      },
    };

    const bridge = createWalletBridge(walletAdapter, rpc(), clock);
    const options = {
      launch,
      approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true as const },
      mint_signer: {
        public_key: launch.mint_address,
        partialSign: async (tx: Transaction) => {
          events.push('original-mint');
          tx.partialSign(mintKey);
          return tx;
        },
      },
      recordSigned: async () => {
        events.push('original-record');
      },
      submitSigned: async (submission: { signature: string }) => {
        events.push('original-submit');
        return submission.signature;
      },
      signal: controller.signal,
    };

    const pending = bridge.executeReviewedLaunch(options);

    // Mutate every mutable reference immediately after invocation while awaits are pending.
    options.mint_signer = {
      public_key: launch.mint_address,
      partialSign: async () => {
        events.push('swapped-mint');
        throw new Error('SHOULD_NOT_RUN');
      },
    };
    walletAdapter.signTransaction = async () => {
      events.push('swapped-wallet');
      throw new Error('SHOULD_NOT_RUN');
    };
    options.recordSigned = async () => {
      events.push('swapped-record');
      throw new Error('SHOULD_NOT_RUN');
    };
    options.submitSigned = async () => {
      events.push('swapped-submit');
      return 'swapped';
    };
    // Dropping options.signal after call must not disable aborting the snapshotted controller.
    options.signal = undefined as unknown as AbortSignal;

    const result = await pending;
    expect(result.status).toBe('submitted');
    expect(events).toEqual(['original-mint', 'original-wallet', 'original-record', 'original-submit']);
  });

  it('still honors abort on the snapshotted AbortSignal even if options.signal is cleared before signing', async () => {
    const launch = await makeLaunch();
    const controller = new AbortController();
    const events: string[] = [];

    const bridge = createWalletBridge(
      {
        public_key: launch.wallet_public_key,
        supported_networks: ['devnet'],
        signTransaction: async (tx) => {
          events.push('wallet');
          tx.partialSign(walletKey);
          return tx;
        },
      },
      rpc(),
      clock,
    );

    const options = {
      launch,
      approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true as const },
      mint_signer: {
        public_key: launch.mint_address,
        partialSign: async (tx: Transaction) => {
          events.push('mint');
          tx.partialSign(mintKey);
          // Clear options.signal and abort the original controller before the next freshness check.
          options.signal = undefined as unknown as AbortSignal;
          controller.abort();
          return tx;
        },
      },
      recordSigned: async () => {
        events.push('record');
      },
      submitSigned: async (s: { signature: string }) => {
        events.push('submit');
        return s.signature;
      },
      signal: controller.signal,
    };

    await expect(bridge.executeReviewedLaunch(options)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'USER_CANCELLED',
    });
    expect(events).toEqual(['mint']);
  });

  it('reads clock.now().getTime() once per freshness check so a flaky Date cannot pass validation then return NaN', async () => {
    const launch = await makeLaunch();
    let getTimeCalls = 0;
    const flakyClock: Clock = {
      now: () =>
        ({
          getTime: () => {
            getTimeCalls += 1;
            return getTimeCalls === 1 ? Date.parse(now) : Number.NaN;
          },
        }) as Date,
    };

    const bridge = createWalletBridge(
      {
        public_key: launch.wallet_public_key,
        supported_networks: ['devnet'],
        signTransaction: async (tx) => {
          tx.partialSign(walletKey);
          return tx;
        },
      },
      rpc(),
      flakyClock,
    );

    await expect(
      bridge.executeReviewedLaunch({
        launch,
        approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true as const },
        mint_signer: {
          public_key: launch.mint_address,
          partialSign: async (tx) => {
            tx.partialSign(mintKey);
            return tx;
          },
        },
        recordSigned: async () => {},
        submitSigned: async (s) => s.signature,
      }),
    ).rejects.toMatchObject({ name: 'LaunchError', code: 'INVALID_QUOTE_CLOCK' });
  });

  it('rejects null/non-object wallet and array approval with LaunchError instead of raw TypeError', async () => {
    const launch = await makeLaunch();
    const validApproval = { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true as const };
    const baseOptions = {
      launch,
      approval: validApproval,
      mint_signer: { public_key: launch.mint_address, partialSign: async (tx: Transaction) => tx },
      recordSigned: async () => {},
      submitSigned: async (s: { signature: string }) => s.signature,
    };

    const nullWalletBridge = createWalletBridge(null as unknown as WalletAdapter, rpc(), clock);
    await expect(nullWalletBridge.executeReviewedLaunch(baseOptions)).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'UNSUPPORTED_WALLET_FEATURE',
    });

    const arrayApproval = Object.assign([], validApproval);
    const okBridge = createWalletBridge(
      {
        public_key: launch.wallet_public_key,
        supported_networks: ['devnet'],
        signTransaction: async (tx) => tx,
      },
      rpc(),
      clock,
    );
    await expect(
      okBridge.executeReviewedLaunch({ ...baseOptions, approval: arrayApproval as unknown as typeof validApproval }),
    ).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'EXPLICIT_USER_APPROVAL_REQUIRED',
    });
  });

  it('snapshots clock.now, reading.getTime, and wallet.supported_networks on single read so mutating getters do not throw raw TypeError', async () => {
    const launch = await makeLaunch();
    let nowArmed = true;
    let nowGetterReads = 0;
    let getTimeGetterReads = 0;
    let networksGetterReads = 0;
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
              return () => Date.parse(launch.quote.quoted_at) + 1000;
            },
          };
        };
      },
    } as unknown as { now: () => Date };
    const oneShotWallet = {
      public_key: launch.wallet_public_key,
      get supported_networks() {
        networksGetterReads += 1;
        return ['devnet'] as const;
      },
      signTransaction: async (tx: Transaction) => {
        tx.partialSign(walletKey);
        return tx;
      },
    } as unknown as WalletAdapter;
    const bridge = createWalletBridge(oneShotWallet, rpc(), oneShotClock);
    const result = await bridge.executeReviewedLaunch({
      launch,
      approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true },
      mint_signer: {
        public_key: launch.mint_address,
        partialSign: async (tx: Transaction) => {
          tx.partialSign(mintKey);
          return tx;
        },
      },
      recordSigned: async () => {},
      submitSigned: async (submission) => submission.signature,
    });
    expect(result.status).toBe('submitted');
    expect(nowGetterReads).toBe(4);
    expect(getTimeGetterReads).toBe(4);
    expect(networksGetterReads).toBe(5);
  });

  it('preserves options this-binding when recordSigned and submitSigned are method-style callbacks', async () => {
    const launch = await makeLaunch();
    const wallet: WalletAdapter = {
      public_key: launch.wallet_public_key,
      supported_networks: ['devnet'],
      signTransaction: async (tx: Transaction) => {
        tx.partialSign(walletKey);
        return tx;
      },
    };
    const bridge = createWalletBridge(wallet, rpc(), clock);
    const recorded: string[] = [];
    const options = {
      launch,
      approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true as const },
      mint_signer: {
        public_key: launch.mint_address,
        partialSign: async (tx: Transaction) => {
          tx.partialSign(mintKey);
          return tx;
        },
      },
      recorded,
      async recordSigned(this: { recorded: string[] }, submission: { signature: string }) {
        this.recorded.push(submission.signature);
      },
      async submitSigned(this: { recorded: string[] }, submission: { signature: string }) {
        return this.recorded[0] === submission.signature ? submission.signature : 'mismatch';
      },
    };
    const result = await bridge.executeReviewedLaunch(options);
    expect(result.status).toBe('submitted');
    expect(recorded).toEqual([result.submission.signature]);
  });

  it('rejects non-Uint8Array serialize() wire outputs (number[], Uint16Array, valueOf coercions) with LaunchError', async () => {
    const makeSignedBytes = async () => {
      const launch = await makeLaunch();
      return launch;
    };
    const wrapSerialize = (tx: Transaction, wire: unknown) =>
      ({
        serializeMessage: () => tx.serializeMessage(),
        verifySignatures: (requireAll?: boolean) => tx.verifySignatures(requireAll),
        signatures: tx.signatures,
        serialize: () => wire,
      }) as unknown as Transaction;

    for (const makeWire of [
      (raw: Buffer) => Array.from(raw),
      (raw: Buffer) => Uint16Array.from(raw),
      (raw: Buffer) => ({ valueOf: () => raw }),
    ]) {
      const launch = await makeSignedBytes();
      const bridge = createWalletBridge(
        {
          public_key: launch.wallet_public_key,
          supported_networks: ['devnet'],
          signTransaction: async (tx) => {
            tx.partialSign(walletKey);
            const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
            return wrapSerialize(tx, makeWire(raw));
          },
        },
        rpc(),
        clock,
      );
      await expect(
        bridge.executeReviewedLaunch({
          launch,
          approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true },
          mint_signer: {
            public_key: launch.mint_address,
            partialSign: async (tx) => {
              tx.partialSign(mintKey);
              return tx;
            },
          },
          recordSigned: async () => {},
          submitSigned: async (submission) => submission.signature,
        }),
      ).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_WALLET_SIGNATURE',
      });
    }
  });

  it('accepts genuine cross-realm Uint8Array wire bytes from signer serialize() and rejects OOB or revoked Proxy bytes', async () => {
    const wrapSerialize = (tx: Transaction, wire: unknown) =>
      ({
        serializeMessage: () => tx.serializeMessage(),
        verifySignatures: (requireAll?: boolean) => tx.verifySignatures(requireAll),
        signatures: tx.signatures,
        serialize: () => wire,
      }) as unknown as Transaction;

    const launch = await makeLaunch();
    const bridge = createWalletBridge(
      {
        public_key: launch.wallet_public_key,
        supported_networks: ['devnet'],
        signTransaction: async (tx) => {
          tx.partialSign(walletKey);
          const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
          const crossRealm = vm.runInNewContext('new Uint8Array(src)', { src: raw });
          return wrapSerialize(tx, crossRealm);
        },
      },
      rpc(),
      clock,
    );
    const result = await bridge.executeReviewedLaunch({
      launch,
      approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true },
      mint_signer: {
        public_key: launch.mint_address,
        partialSign: async (tx) => {
          tx.partialSign(mintKey);
          return tx;
        },
      },
      recordSigned: async () => {},
      submitSigned: async (submission) => submission.signature,
    });
    expect(result.status).toBe('submitted');

    const launchBad = await makeLaunch();
    const badBridge = createWalletBridge(
      {
        public_key: launchBad.wallet_public_key,
        supported_networks: ['devnet'],
        signTransaction: async (tx) => {
          tx.partialSign(walletKey);
          const raw = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
          const { proxy, revoke } = Proxy.revocable(raw, {});
          revoke();
          return wrapSerialize(tx, proxy);
        },
      },
      rpc(),
      clock,
    );
    await expect(
      badBridge.executeReviewedLaunch({
        launch: launchBad,
        approval: { intent_id: launchBad.intent_id, message_hash: launchBad.message_hash, user_approved: true },
        mint_signer: {
          public_key: launchBad.mint_address,
          partialSign: async (tx) => {
            tx.partialSign(mintKey);
            return tx;
          },
        },
        recordSigned: async () => {},
        submitSigned: async (submission) => submission.signature,
      }),
    ).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_WALLET_SIGNATURE',
    });
  });
});
