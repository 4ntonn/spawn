import {describe,expect,it} from 'vitest';
import {prepareLaunch,validatePreparedLaunch} from '../src/launch.js';
import {input,rpc,clock} from './fixtures.js';

// Creation allocates new accounts (mint, metadata, bonding curve), so the
// simulated account rent for a creation-only launch is always positive. A
// zero-rent quote understates what the wallet will actually pay, and the
// max-spend check is only as honest as the quote it is checked against.
describe('creation launch quotes must carry positive account rent',()=>{
 it('refuses a simulated zero-rent quote in prepareLaunch',async()=>{
  const zeroRent=rpc({simulateAndQuote:async()=>({err:null,account_rent_lamports:'0',wallet_balance_lamports:'100000000',rent_source:'simulation_account_allocations'})});
  await expect(prepareLaunch(input,zeroRent,clock)).rejects.toMatchObject({name:'LaunchError',code:'INCOMPLETE_RENT_QUOTE'});
 });
 it('refuses a prepared launch whose quote rent was zeroed',async()=>{
  const launch=await prepareLaunch(input,rpc(),clock);
  const zeroed=structuredClone(launch);
  zeroed.quote.account_rent_lamports='0' as typeof zeroed.quote.account_rent_lamports;
  zeroed.quote.estimated_total_lamports=zeroed.quote.network_fee_lamports;
  zeroed.review.quote=structuredClone(zeroed.quote);
  await expect(validatePreparedLaunch(zeroed)).rejects.toMatchObject({name:'LaunchError',code:'QUOTE_MISMATCH'});
 });
 it('still prepares and validates the ordinary positive-rent quote',async()=>{
  const launch=await prepareLaunch(input,rpc(),clock);
  expect(launch.quote.account_rent_lamports).toBe('2000000');
  await expect(validatePreparedLaunch(launch)).resolves.toBeUndefined();
 });
});
