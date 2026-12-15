import { describe,expect,it,vi } from 'vitest';
import { prepareLaunch } from '../src/launch.js';
import type { Clock } from '../src/types.js';
import { input,rpc,now } from './fixtures.js';

describe('prepareLaunch reads its clock the way verifyLaunchReceipt does',()=>{
 it.each([
  ['null',null],
  ['an object without now',{}],
  ['a non-function now',{now:'2026-10-03T21:20:00.000Z'}],
  ['a now returning epoch milliseconds',{now:()=>Date.parse(now)}],
  ['a now returning an ISO string',{now:()=>now}],
  ['a now returning an invalid Date',{now:()=>new Date(Number.NaN)}],
  ['a now that throws',{now:()=>{throw new TypeError('clock exploded');}}],
  ['a reading whose getTime throws',{now:()=>({getTime:()=>{throw new TypeError('clock exploded');},toISOString:()=>now})}],
  ['a reading whose toISOString throws',{now:()=>({getTime:()=>Date.parse(now),toISOString:()=>{throw new TypeError('clock exploded');}})}],
 ])('refuses %s with INVALID_QUOTE_CLOCK before any RPC read',async(_name,badClock)=>{
  const getGenesisHash=vi.fn(async()=>input.expected_genesis_hash);
  await expect(prepareLaunch(input,rpc({getGenesisHash}),badClock as unknown as Clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_QUOTE_CLOCK'});
  expect(getGenesisHash).not.toHaveBeenCalled();
 });

 it('refuses a malformed second read before the transaction expiry check',async()=>{
  const reads=[new Date(now),Date.parse(now)];
  const clock={now:()=>reads.shift()} as unknown as Clock;
  await expect(prepareLaunch(input,rpc(),clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_QUOTE_CLOCK'});
  expect(reads).toEqual([]);
 });
});
