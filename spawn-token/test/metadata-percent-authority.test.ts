import {describe,expect,it} from 'vitest';
import {validatePublicHttps,validatePublicMetadata} from '../src/metadata.js';
import {prepareLaunch} from '../src/launch.js';
import {input,rpc,clock} from './fixtures.js';
const publicValue={name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org',website:'https://spawn.example.org/agents/public-01'};
// WHATWG percent-decodes the host (`%65xample.com`, `assets%2eexample.org`)
// before validatePublicHttps judges it, so the stored on-chain URI would not
// be the host that was checked. New writes refuse a percent in the authority;
// percent-escapes in the path stay allowed.
const percentHosts=['%65xample.com','%61ssets.example.org','assets%2eexample.org','example.com%2e'];
describe('validatePublicHttps refuses percent-encoded authorities',()=>{
 it.each(percentHosts)('rejects https://%s/ as INVALID_PUBLIC_URL',host=>{
  expect(()=>validatePublicHttps(`https://${host}/m.json`)).toThrow('INVALID_PUBLIC_URL');
  expect(()=>validatePublicMetadata({...publicValue,image:`https://${host}/image.png`})).toThrow('INVALID_PUBLIC_URL');
 });
 it('rejects a percent-encoded metadata_uri in prepareLaunch before any RPC read',async()=>{
  let reads=0;
  const counted=rpc({getGenesisHash:async()=>{reads++;return input.expected_genesis_hash;}});
  await expect(prepareLaunch({...input,metadata_uri:'https://%61ssets.example.org/m.json'},counted,clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_PUBLIC_URL'});
  expect(reads).toBe(0);
 });
 it('still accepts percent-escapes in the path',()=>{
  expect(()=>validatePublicHttps('https://assets.example.org/sha256%2Dabc.json')).not.toThrow();
 });
});
