import { describe, expect, it } from 'vitest';
import { Keypair, PublicKey, Transaction, type AccountInfo } from '@solana/web3.js';
import { BorshAccountsCoder, BN, type Idl } from '@coral-xyz/anchor';
import { MintLayout, TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { bondingCurvePda, pumpIdl, PUMP_PROGRAM_ID } from '@pump-fun/pump-sdk';
import bs58 from 'bs58';
import { createFrontendWalletBridge, type BackendLaunchEnvelope } from '../src/frontend.js';
import { prepareLaunch, validateLaunchInput, validatePreparedLaunch } from '../src/launch.js';
import { canonicalJson, LaunchError, validatePublicMetadata } from '../src/metadata.js';
import { verifyLaunchReceipt } from '../src/receipt.js';
import { createWalletBridge } from '../src/wallet.js';
import type { Clock, LaunchInput, LaunchRpc, PreparedLaunch, ReceiptRpc } from '../src/types.js';
import { clock, input, rpc } from './fixtures.js';

describe('metadata.ts and launch.ts single-descriptor, own-data, and revoked-proxy guards', () => {
  it('canonicalJson reads each own property descriptor once so a fluctuating Proxy descriptor trap cannot throw TypeError or tamper values', () => {
    let descriptorReads = 0;
    const proxy = new Proxy(
      { a: 1, b: 2 },
      {
        getOwnPropertyDescriptor(target, prop) {
          if (prop === 'a') {
            descriptorReads += 1;
            if (descriptorReads > 1) return undefined;
          }
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
      },
    );
    expect(canonicalJson(proxy)).toBe('{"a":1,"b":2}');
    expect(descriptorReads).toBe(1);
  });

  it('validatePublicMetadata and canonicalJson fail closed with LaunchError on revoked Proxy inputs', () => {
    const { proxy: revoked, revoke } = Proxy.revocable({ a: 1 }, {});
    revoke();

    let metaErr: unknown;
    try {
      validatePublicMetadata(revoked);
    } catch (err) {
      metaErr = err;
    }
    expect(metaErr).toBeInstanceOf(LaunchError);
    expect((metaErr as LaunchError).code).toBe('INVALID_METADATA');

    let canonErr: unknown;
    try {
      canonicalJson(revoked);
    } catch (err) {
      canonErr = err;
    }
    expect(canonErr).toBeInstanceOf(LaunchError);
    expect((canonErr as LaunchError).code).toBe('NON_CANONICAL_VALUE');
  });

  it('validateLaunchInput rejects prototype-inherited fields, getter accessors, and revoked Proxies with LaunchError', () => {
    const inherited = Object.create(input) as LaunchInput;
    expect(() => validateLaunchInput(inherited)).toThrow(LaunchError);

    let expiryReads = 0;
    const getterInput = Object.defineProperty(
      { ...input },
      'expires_at',
      {
        enumerable: true,
        configurable: true,
        get() {
          expiryReads += 1;
          return input.expires_at;
        },
      },
    ) as LaunchInput;
    expect(() => validateLaunchInput(getterInput)).toThrow(LaunchError);
    expect(expiryReads).toBe(0);

    const { proxy: revokedInput, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => validateLaunchInput(revokedInput as unknown as LaunchInput)).toThrow(LaunchError);
  });

  it('prepareLaunch and validatePreparedLaunch reject array-shaped program accounts and revoked Proxy clocks/envelopes with LaunchError', async () => {
    const arrayProgram = Object.assign([], { executable: true }) as unknown as Awaited<
      ReturnType<LaunchRpc['getProgramAccount']>
    >;
    await expect(
      prepareLaunch(input, rpc({ getProgramAccount: async () => arrayProgram }), clock),
    ).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'PUMP_PROGRAM_UNAVAILABLE',
    });

    const { proxy: revokedClock, revoke: revokeClock } = Proxy.revocable({}, {});
    revokeClock();
    await expect(
      prepareLaunch(input, rpc(), revokedClock as unknown as Clock),
    ).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'INVALID_QUOTE_CLOCK',
    });

    const { proxy: revokedPrepared, revoke: revokePrepared } = Proxy.revocable({}, {});
    revokePrepared();
    await expect(
      validatePreparedLaunch(revokedPrepared as unknown as PreparedLaunch),
    ).rejects.toMatchObject({
      name: 'LaunchError',
      code: 'UNKNOWN_LAUNCH_FIELD',
    });
  });

  it('reports consistent clock error codes for revoked clocks and revoked Date readings across prepareLaunch, frontend, wallet, and verifyLaunchReceipt', async () => {
    const walletKey = Keypair.fromSeed(new Uint8Array(32).fill(51));
    const mintKey = Keypair.fromSeed(new Uint8Array(32).fill(53));
    const launch = await prepareLaunch(
      { ...input, wallet_public_key: walletKey.publicKey.toBase58(), mint_address: mintKey.publicKey.toBase58() },
      rpc(),
      clock,
    );
    const makeRevokedClock = (): Clock => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy as unknown as Clock;
    };
    const makeRevokedReadingClock = (): Clock => ({
      now() {
        const { proxy, revoke } = Proxy.revocable(new Date(0), {});
        revoke();
        return proxy;
      },
    });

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
    const walletAdapter = {
      public_key: launch.wallet_public_key,
      supported_networks: ['devnet'] as const,
      signTransaction: async (tx: Transaction) => {
        tx.partialSign(walletKey);
        return tx;
      },
    };
    const signedTx = Transaction.from(Buffer.from(launch.unsigned_transaction_base64, 'base64'));
    signedTx.partialSign(walletKey, mintKey);
    const sig = bs58.encode(signedTx.signature!);
    const mintData = Buffer.alloc(166);
    MintLayout.encode(
      {
        mintAuthorityOption: 0,
        mintAuthority: PublicKey.default,
        supply: 1_000_000_000_000_000n,
        decimals: 6,
        isInitialized: true,
        freezeAuthorityOption: 0,
        freezeAuthority: PublicKey.default,
      },
      mintData,
    );
    mintData[165] = 1;
    const curveFields = (pumpIdl.types.find(t => t.name === 'BondingCurve')!.type as { fields: { name: string; type: unknown }[] }).fields;
    const curveRecord: Record<string, unknown> = Object.fromEntries(
      curveFields.map(f => [f.name, f.type === 'bool' ? false : f.type === 'pubkey' ? PublicKey.default : new BN(0)]),
    );
    curveRecord.creator = walletKey.publicKey;
    const curveData = await new BorshAccountsCoder(pumpIdl as Idl).encode('BondingCurve', curveRecord);
    const curveAddr = bondingCurvePda(mintKey.publicKey).toBase58();
    const acct = (data: Buffer, owner: PublicKey): AccountInfo<Buffer> => ({
      data, owner, executable: false, lamports: 2_000_000, rentEpoch: 0,
    });
    const receiptRpc: ReceiptRpc = {
      getGenesisHash: async () => launch.expected_genesis_hash,
      getSignatureStatus: async () => ({ confirmation_status: 'finalized', err: null, slot: 123 }),
      getTransaction: async () => ({
        message_base64: launch.unsigned_message_base64,
        signatures: signedTx.signatures.map(s => bs58.encode(s.signature!)),
        meta_err: null,
        slot: 123,
      }),
      getAccount: async address =>
        address === launch.mint_address ? acct(mintData, TOKEN_2022_PROGRAM_ID)
          : address === curveAddr ? acct(curveData, PUMP_PROGRAM_ID)
          : null,
    };

    for (const badClock of [makeRevokedClock(), makeRevokedReadingClock()]) {
      await expect(prepareLaunch(input, rpc(), badClock)).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_QUOTE_CLOCK',
      });

      const frontendBridge = createFrontendWalletBridge({
        wallet: walletAdapter,
        rpc: rpc(),
        clock: badClock,
        resolveMintSigner: async () => ({ public_key: launch.mint_address, partialSign: async tx => tx }),
        confirmReview: async () => true,
        recordSigned: async () => {},
        submitSigned: async s => s.signature,
      });
      await expect(frontendBridge.reviewAndSubmit(envelope)).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_QUOTE_CLOCK',
      });

      const walletBridge = createWalletBridge(walletAdapter, rpc(), badClock);
      await expect(
        walletBridge.executeReviewedLaunch({
          launch,
          approval: { intent_id: launch.intent_id, message_hash: launch.message_hash, user_approved: true },
          mint_signer: { public_key: launch.mint_address, partialSign: async tx => tx },
          recordSigned: async () => {},
          submitSigned: async s => s.signature,
        }),
      ).rejects.toMatchObject({
        name: 'LaunchError',
        code: 'INVALID_QUOTE_CLOCK',
      });

      expect(await verifyLaunchReceipt(launch, sig, receiptRpc, badClock)).toEqual({
        status: 'rejected',
        reason: 'INVALID_VERIFICATION_CLOCK',
      });
    }
  });
});
