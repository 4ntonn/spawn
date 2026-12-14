import {describe,expect,it} from 'vitest';
import {validatePublicHttps,validatePublicMetadata,validateStoredLaunchUri} from '../src/metadata.js';
import {prepareLaunch} from '../src/launch.js';
import {input,rpc,clock} from './fixtures.js';
const publicValue={name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org',website:'https://spawn.example.org/agents/public-01'};
// Delegated TLDs are letters only (ccTLD/gTLD) or xn-- punycode for IDN
// TLDs. The generic label grammar accepted a final label that cannot be a
// delegated TLD, so permanent public token metadata could point at a host
// that can never resolve publicly or carry a publicly trusted certificate.
const impossibleTldHosts=['assets.example.c0m','assets.example.1a','assets.example.x','assets.example.co-m','assets.example.c0m.'];
describe('validatePublicHttps refuses a final label that cannot be a delegated TLD',()=>{
 it.each(impossibleTldHosts)('rejects https://%s/ as INVALID_PUBLIC_URL',host=>{
  expect(()=>validatePublicHttps(`https://${host}/m.json`)).toThrow('INVALID_PUBLIC_URL');
  expect(()=>validatePublicMetadata({...publicValue,image:`https://${host}/image.png`})).toThrow('INVALID_PUBLIC_URL');
 });
 it('rejects such a metadata_uri in prepareLaunch before any RPC read',async()=>{
  let reads=0;
  const counted=rpc({getGenesisHash:async()=>{reads++;return input.expected_genesis_hash;}});
  await expect(prepareLaunch({...input,metadata_uri:'https://assets.example.c0m/m.json'},counted,clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_PUBLIC_URL'});
  expect(reads).toBe(0);
 });
 it.each(['123.example.com','assets.example.co','assets.example.xn--p1ai'])('still accepts the public host %s',host=>{
  expect(()=>validatePublicHttps(`https://${host}/m.json`)).not.toThrow();
 });
 it('keeps stored launch reconstruction on the old rule',()=>{
  expect(()=>validateStoredLaunchUri('https://assets.example.c0m/m.json')).not.toThrow();
 });
});
