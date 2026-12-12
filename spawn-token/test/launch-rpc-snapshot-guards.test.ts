import { describe, expect, it } from 'vitest';
import { PublicKey } from '@solana/web3.js';
import { prepareLaunch, validateLaunchInput, validatePreparedLaunch } from '../src/launch.js';
import { LaunchError } from '../src/metadata.js';
import type { Clock, LaunchInput, PreparedLaunch } from '../src/types.js';
import { clock, input, rpc } from './fixtures.js';

const ALT_BLOCKHASH = new PublicKey(new Uint8Array(32).fill(9)).toBase58();

describe('launch.ts strict RPC, clock, expiry, and snapshot guards', () => {
  it('rejects non-string expires_at (including Symbol) with LaunchError INVALID_EXPIRY instead of raw TypeError', () => {
    for (const badExpiry of [Symbol('expiry'), 1700000000000, new Date(), null, {}]) {
      let caught: unknown;
      try {
        validateLaunchInput({ ...input, expires_at: badExpiry as unknown as string });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaunchError);
      expect((caught as LaunchError).code).toBe('INVALID_EXPIRY');
    }
  });

  it('requires strict boolean executable === true from rpc.getProgramAccount', async () => {
    for (const badExecutable of ['false', 'true', 1, {}, []]) {
      let caught: unknown;
      try {
        await prepareLaunch(
          input,
          rpc({ getProgramAccount: async () => ({ executable: badExecutable as unknown as boolean }) }),
          clock,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(LaunchError);
      expect((caught as LaunchError).code).toBe('PUMP_PROGRAM_UNAVAILABLE');
    }
  });

  it('snapshots latest blockhash and simulation quote once across awaits in prepareLaunch', async () => {
    const latestObj = {
      blockhash: new PublicKey(new Uint8Array(32).fill(7)).toBase58(),
      last_valid_block_height: 100,
    };
    const simObj = {
      err: null,
      account_rent_lamports: '2000000' as const,
      wallet_balance_lamports: '100000000' as const,
      rent_source: 'simulation_account_allocations' as const,
    };
    const provider = rpc({
      getLatestBlockhash: async () => latestObj,
      simulateAndQuote: async () => simObj,
      getBlockHeight: async () => {
        // Mutate previously returned RPC objects after spend checks, before return assembly.
        latestObj.blockhash = ALT_BLOCKHASH;
        latestObj.last_valid_block_height = 999999;
        (simObj as { account_rent_lamports: string }).account_rent_lamports = '999999999';
        (simObj as { wallet_balance_lamports: string }).wallet_balance_lamports = '1';
        return 100;
      },
    });

    const prepared = await prepareLaunch(input, provider, clock);
    expect(prepared.blockhash).toBe(new PublicKey(new Uint8Array(32).fill(7)).toBase58());
    expect(prepared.last_valid_block_height).toBe(100);
    expect(prepared.quote.account_rent_lamports).toBe('2000000');
    expect(prepared.quote.wallet_balance_lamports).toBe('100000000');
    await validatePreparedLaunch(prepared);
  });

  it('snapshots quote clock timestamp once so mutable Date or inconsistent toISOString cannot corrupt quoted_at', async () => {
    const startMs = clock.now().getTime();
    const expectedIso = new Date(startMs).toISOString();
    const mutableDate = new Date(startMs);
    const mutableClock: Clock = { now: () => mutableDate };
    const provider = rpc({
      getFeeForMessage: async () => {
        // Mutate the Date returned by clock.now() while prepareLaunch is awaiting RPCs.
        mutableDate.setTime(startMs - 120_000);
        return '10000';
      },
    });

    const prepared = await prepareLaunch(input, provider, mutableClock);
    expect(prepared.quote.quoted_at).toBe(expectedIso);
    await validatePreparedLaunch(prepared);

    // Duck-typed clock whose toISOString() disagrees with getTime() must fail closed with INVALID_QUOTE_CLOCK.
    const inconsistentClock: Clock = {
      now: () =>
        ({
          getTime: () => startMs,
          toISOString: () => '2026-10-03T00:00:00.000Z',
        }) as unknown as Date,
    };
    let caught: unknown;
    try {
      await prepareLaunch(input, rpc(), inconsistentClock);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe('INVALID_QUOTE_CLOCK');

    // Finite timestamps outside ECMAScript Date range (+/-8.64e15 ms) must fail closed with INVALID_QUOTE_CLOCK, not RangeError.
    for (const outOfRangeMs of [1e20, -1e20, 8.64e15 + 1]) {
      const outOfRangeClock: Clock = {
        now: () =>
          ({
            getTime: () => outOfRangeMs,
            toISOString: () => expectedIso,
          }) as unknown as Date,
      };
      let rangeCaught: unknown;
      try {
        await prepareLaunch(input, rpc(), outOfRangeClock);
      } catch (err) {
        rangeCaught = err;
      }
      expect(rangeCaught).toBeInstanceOf(LaunchError);
      expect((rangeCaught as LaunchError).code).toBe('INVALID_QUOTE_CLOCK');
    }
  });

  it('clones launch before inspecting keys in validatePreparedLaunch so a hostile proxy throws LaunchError instead of a raw error', async () => {
    const valid = await prepareLaunch(input, rpc(), clock);
    const hostileProxy = new Proxy(valid, {
      ownKeys() {
        throw new Error('hostile ownKeys');
      },
    }) as unknown as PreparedLaunch;

    let caught: unknown;
    try {
      await validatePreparedLaunch(hostileProxy);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(LaunchError);
    expect((caught as LaunchError).code).toBe('INVALID_LAUNCH_STATE');
  });
});
