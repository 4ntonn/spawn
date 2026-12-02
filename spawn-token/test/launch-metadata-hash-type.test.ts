import { describe,expect,it,vi } from 'vitest';
import { prepareLaunch,validatePreparedLaunch } from '../src/launch.js';
import type { LaunchInput,PreparedLaunch } from '../src/types.js';
import { input,rpc,clock } from './fixtures.js';

// RegExp.prototype.test converts its argument to a string, so these match the pattern on their own.
const wrapped:[string,unknown][]=[
 ['a one-element array',[input.metadata_hash]],
 ['a String object',new String(input.metadata_hash)],
];

describe('validateLaunchInput reads metadata_hash as a string, like every other text field',()=>{
 it.each(wrapped)('prepareLaunch refuses %s with INVALID_METADATA_HASH before any RPC read',async(_name,metadata_hash)=>{
  const getGenesisHash=vi.fn(async()=>input.expected_genesis_hash);
  await expect(prepareLaunch({...input,metadata_hash} as unknown as LaunchInput,rpc({getGenesisHash}),clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_METADATA_HASH'});
  expect(getGenesisHash).not.toHaveBeenCalled();
 });

 it.each(wrapped)('validatePreparedLaunch refuses %s with INVALID_METADATA_HASH',async(_name,metadata_hash)=>{
  const launch=await prepareLaunch(input,rpc(),clock);
  await expect(validatePreparedLaunch({...launch,metadata_hash} as unknown as PreparedLaunch)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_METADATA_HASH'});
 });

 it('still prepares a launch with a string hash',async()=>{
  const launch=await prepareLaunch(input,rpc(),clock);
  expect(launch.metadata_hash).toBe(input.metadata_hash);
  expect(launch.review.metadata_hash).toBe(input.metadata_hash);
  await expect(validatePreparedLaunch(launch)).resolves.toBeUndefined();
 });
});
