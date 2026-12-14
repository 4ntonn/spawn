import {describe,expect,it} from 'vitest';
import {validatePublicMetadata} from '../src/metadata.js';
const publicValue={name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org'};
// The description is permanent public token metadata. Name and symbol go
// through validateText, which refuses blank-rendering text, controls and bidi
// overrides; the description was only checked for length, NUL and lone
// surrogates, so a blank or display-spoofing description was stored forever.
describe('validatePublicMetadata description must render as plain visible text',()=>{
 it.each(['   ','\n\t ','\u200b','\u2060\ufeff','\u200d','\u2800','\u115f','\u3164','\uffa0','\ufff9','\ufffb','\u{13430}','\u{1343f}','\u0301','\u20d0','\u0301\u20d0'])('rejects blank-rendering description %j',description=>{
  expect(()=>validatePublicMetadata({...publicValue,description})).toThrow('INVALID_DESCRIPTION');
 });
 it('still accepts format controls embedded in visible prose',()=>{
  for (const description of ['Fictional \u{13430} archivist','Fictional \ufff9 archivist']) {
   expect(validatePublicMetadata({...publicValue,description}).description).toBe(description);
  }
 });
 it.each(['\u202Eevil','a\u2066b','a\u0007b','a\u001Bb','a\u0085b'])('rejects control/bidi description %j',description=>{
  expect(()=>validatePublicMetadata({...publicValue,description})).toThrow('INVALID_DESCRIPTION');
 });
 it('still accepts ordinary multiline description text',()=>{
  const description='First line.\r\nSecond line with a\ttab and an emoji sequence 👩\u200d💻.';
  expect(validatePublicMetadata({...publicValue,description}).description).toBe(description);
 });
});
