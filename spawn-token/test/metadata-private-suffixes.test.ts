import { describe, expect, it } from 'vitest';
import { validatePublicHttps, validatePublicMetadata } from '../src/metadata.js';
import { prepareLaunch } from '../src/launch.js';
import { input, rpc, clock } from './fixtures.js';
const publicValue = {name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org',website:'https://spawn.example.org/agents/public-01'};
// The clipper import policy (services/clipper-modal/spawn_clipper/policy.py, _BLOCKED_SUFFIXES) refuses these
// private-network names; a permanent public token URL must not point at one either.
const privateHosts = ['nas.home.arpa','1.0.0.10.in-addr.arpa','arpa','router.lan','lan','printer.home','wiki.corp','portal.intranet','nas.home.arpa.','router.LAN','assets.example','assets.example.'];
describe('validatePublicHttps refuses private-network names like the clipper import policy',()=>{
 it.each(privateHosts)('rejects https://%s/ as INVALID_PUBLIC_URL',host=>{
  expect(()=>validatePublicHttps(`https://${host}/m.json`)).toThrow('INVALID_PUBLIC_URL');
  expect(()=>validatePublicMetadata({...publicValue,image:`https://${host}/image.png`})).toThrow('INVALID_PUBLIC_URL');
 });
 it('rejects a private-network metadata_uri in prepareLaunch before any RPC read',async()=>{
  let reads=0;
  const counted=rpc({getGenesisHash:async()=>{reads++;return input.expected_genesis_hash;}});
  await expect(prepareLaunch({...input,metadata_uri:'https://nas.home.arpa/m.json'},counted,clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_PUBLIC_URL'});
  expect(reads).toBe(0);
 });
 it.each(['assets.example.org','cdn.homeassets.net','lanes.example.com','corporate.example.org','example.com','arpanet.example.org','my-home.example.org'])('still accepts the public host %s',host=>{
  expect(()=>validatePublicHttps(`https://${host}/m.json`)).not.toThrow();
 });
});
