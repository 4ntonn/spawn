import { afterEach,describe,expect,it,vi } from 'vitest';
import { prepareLaunch,validatePreparedLaunch } from '../src/launch.js';
import { validatePublicMetadata } from '../src/metadata.js';
import { input,rpc,clock } from './fixtures.js';

// validateText refuses U+200B, U+2060 and U+FEFF (#1048) but still admits a
// name or symbol made only of the other characters that render as nothing:
// the U+200C/U+200D joiners, U+00AD, U+034F, U+FE0F, the Braille blank
// U+2800 and the Hangul fillers. The token would launch with a blank name.
// Lone Mn/Me combining marks (U+0301, U+20D0) are the same: with no base
// character to render on, a name or symbol of only marks displays blank.
const blank:[string,string][]=[
 ['Hangul filler U+3164','ㅤ'],
 ['Hangul filler U+115F','ᅟ'],
 ['half-width filler U+FFA0','ﾠ'],
 ['Braille blank U+2800','⠀'],
 ['joiners U+200C U+200D','\u200c\u200d'],
 ['soft hyphen and grapheme joiner','­͏'],
 ['variation selector U+FE0F','️'],
 ['lone combining acute U+0301','\u0301'],
 ['lone combining mark U+20D0','\u20d0'],
 ['lone combining marks U+0301 U+20D0','\u0301\u20d0'],
];
const metadata={name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org'};

afterEach(()=>{vi.doUnmock('../src/metadata.js');vi.resetModules();});

describe('a new launch needs a visible token name and symbol',()=>{
 it.each(blank)('prepareLaunch refuses a name of only %s before any RPC read',async(_label,value)=>{
  const getGenesisHash=vi.fn(async()=>input.expected_genesis_hash);
  await expect(prepareLaunch({...input,name:value},rpc({getGenesisHash}),clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_NAME'});
  expect(getGenesisHash).not.toHaveBeenCalled();
 });

 it.each(blank)('prepareLaunch refuses a symbol of only %s',async(_label,value)=>{
  await expect(prepareLaunch({...input,symbol:value},rpc(),clock)).rejects.toMatchObject({name:'LaunchError',code:'INVALID_SYMBOL'});
 });

 it.each(blank)('validatePublicMetadata refuses a name or symbol of only %s',(_label,value)=>{
  expect(()=>validatePublicMetadata({...metadata,name:value})).toThrow(expect.objectContaining({name:'LaunchError',code:'INVALID_NAME'}));
  expect(()=>validatePublicMetadata({...metadata,symbol:value})).toThrow(expect.objectContaining({name:'LaunchError',code:'INVALID_SYMBOL'}));
 });

 it('still accepts joiners and fillers inside visible text',async()=>{
  const name='Fam \u{1F468}‍\u{1F469}‍\u{1F467}',symbol='\u{1F680}️';
  const launch=await prepareLaunch({...input,name,symbol},rpc(),clock);
  await expect(validatePreparedLaunch(launch)).resolves.toBeUndefined();
  expect(validatePublicMetadata({...metadata,name,symbol}).name).toBe(name);
  // A combining mark on a visible base is real text, not a blank name.
  expect(validatePublicMetadata({...metadata,name:'Cafe\u0301',symbol:'E\u20d0'}).name).toBe('Cafe\u0301');
 });

 it('validatePreparedLaunch still reads a launch prepared before the rule',async()=>{
  // Build the stored launch with the pre-rule prepareLaunch (visible check off).
  vi.resetModules();
  vi.doMock('../src/metadata.js',async importOriginal=>({...await importOriginal<typeof import('../src/metadata.js')>(),requireVisibleText:()=>{}}));
  const legacy=await (await import('../src/launch.js')).prepareLaunch({...input,name:'ㅤ',symbol:'⠀'},rpc(),clock);
  vi.doUnmock('../src/metadata.js');
  vi.resetModules();
  await expect((await import('../src/launch.js')).validatePreparedLaunch(legacy)).resolves.toBeUndefined();
 });
});
