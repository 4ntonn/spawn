import {describe,expect,it} from 'vitest';
import {validatePublicHttps,validatePublicMetadata} from '../src/metadata.js';
import {prepareLaunch} from '../src/launch.js';
import {input,rpc,clock} from './fixtures.js';
const publicValue={name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org',website:'https://spawn.example.org/agents/public-01'};
// .onion (RFC 7686) and .alt (RFC 9476) are special-use names that never
// resolve on the public DNS. Permanent public token metadata pointing at one
// is not a public URL, exactly like the reserved names already refused.
const specialUseHosts=['hidden-service.onion','assets.hidden-service.onion','name.alt','assets.name.alt','hidden-service.ONION','name.alt.'];
describe('validatePublicHttps refuses special-use .onion/.alt names',()=>{
 it.each(specialUseHosts)('rejects https://%s/ as INVALID_PUBLIC_URL',host=>{
  expect(()=>validatePublicHttps(`https://${host}/m.json`)).toThrow('INVALID_PUBLIC_URL');
  expect(()=>validatePublicMetadata({...publicValue,image:`https://${host}/image.png`})).toThrow('INVALID_PUBLIC_URL');
 });
 it('rejects an .onion metadata_uri in prepareLaunch before any RPC read',async()=>{
  let reads=0;
  const counted=rpc({getGenesisHash:async()=>{reads++;return input.expected_genesis_hash;}});
  await expect(prepareLaunch({...input,metadata_uri:'https://hidden-service.onion/m.json'},counted,clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_PUBLIC_URL'});
  expect(reads).toBe(0);
 });
 it.each(['onion.example.org','altitude.example.org','my-alt.example.org'])('still accepts the public host %s',host=>{
  expect(()=>validatePublicHttps(`https://${host}/m.json`)).not.toThrow();
 });
});
