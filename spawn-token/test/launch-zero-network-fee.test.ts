import {describe,expect,it} from 'vitest';
import {prepareLaunch,validatePreparedLaunch} from '../src/launch.js';
import {input,rpc,clock} from './fixtures.js';

// A creation launch always carries two required signers (wallet and mint),
// so the network fee for its message can never be zero. A zero-fee quote
// understates what the wallet will actually pay, and the max-spend check is
// only as honest as the quote it is checked against.
describe('creation launch quotes must carry a positive network fee',()=>{
 it('refuses a zero network-fee quote in prepareLaunch',async()=>{
  const zeroFee=rpc({getFeeForMessage:async()=>'0'});
  await expect(prepareLaunch(input,zeroFee,clock)).rejects.toMatchObject({name:'LaunchError',code:'INCOMPLETE_NETWORK_QUOTE'});
 });
 it('refuses a prepared launch whose quote network fee was zeroed',async()=>{
  const launch=await prepareLaunch(input,rpc(),clock);
  const zeroed=structuredClone(launch);
  zeroed.quote.network_fee_lamports='0' as typeof zeroed.quote.network_fee_lamports;
  zeroed.quote.estimated_total_lamports=zeroed.quote.account_rent_lamports;
  zeroed.review.quote=structuredClone(zeroed.quote);
  await expect(validatePreparedLaunch(zeroed)).rejects.toMatchObject({name:'LaunchError',code:'QUOTE_MISMATCH'});
 });
 it('still prepares and validates the ordinary positive-fee quote',async()=>{
  const launch=await prepareLaunch(input,rpc(),clock);
  expect(launch.quote.network_fee_lamports).toBe('10000');
  await expect(validatePreparedLaunch(launch)).resolves.toBeUndefined();
 });
});
