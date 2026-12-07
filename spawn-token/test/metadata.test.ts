import { describe, expect, it } from 'vitest';
import * as candidate from '../src/metadata.js';
const api = candidate as unknown as {
 validatePublicMetadata(value:unknown):Record<string,unknown>;
 canonicalJson(value:unknown):string;
 sha256(value:string|Uint8Array):Promise<string>;
};
const publicValue = {name:'SPAWN Archivist',symbol:'SPWN',description:'Fictional archivist',image:'https://assets.example.org/image.png',showName:true,createdOn:'https://spawn.example.org',website:'https://spawn.example.org/agents/public-01'};
describe('public metadata',()=>{
 it('returns a validated immutable public projection',()=>expect(api.validatePublicMetadata(publicValue)).toEqual(publicValue));
 it('accepts a public FQDN with a trailing dot',()=>expect(api.validatePublicMetadata({...publicValue,image:'https://assets.example.org./image.png'})).toEqual({...publicValue,image:'https://assets.example.org./image.png'}));
 for (const field of ['system_instructions','memory','owner_id','private_key','api_key','chat','wallet_balance']) {
  it(`rejects ${field} rather than silently publishing it`,()=>expect(()=>api.validatePublicMetadata({...publicValue,[field]:'private'})).toThrow(/FIELD/));
 }
 it.each(['http://assets.example.org/a','https://user:secret@assets.example.org/a','https://@assets.example.org/a','https://:@assets.example.org/a','https:@assets.example.org/a','https:/@assets.example.org/a','https:///@assets.example.org/a','https:\\\\@assets.example.org/a','https://127.0.0.1/a','https://localhost/a','https://[::1]/a','https://10.0.0.1/a','https://localhost./a','https://sub.localhost./a','https://foo.local./a','https://foo.internal./a','https://foo.test./a','https://foo.invalid./a','https://127.0.0.1./a','https://10.0.0.1./a'])('rejects non-public HTTPS image %s',(image)=>expect(()=>api.validatePublicMetadata({...publicValue,image})).toThrow(/URL/));
  it.each(['https://assets.example.org/image .png','https://assets.example.org/a<b>.png','https://assets.example.org/%zz.png','https://assets.example.org/%2.png','https://assets.example.org/café.png','https://assets.example.org/🦄.png'])('rejects raw URL characters WHATWG parsing would rewrite %s',(image)=>expect(()=>api.validatePublicMetadata({...publicValue,image})).toThrow(/INVALID_PUBLIC_URL/));
it('allows @ inside the URL path when authority has no userinfo',()=>expect(api.validatePublicMetadata({...publicValue,image:'https://assets.example.org/a@b'}).image).toBe('https://assets.example.org/a@b'));
 it('enforces UTF8 byte lengths instead of string code-unit lengths',()=>expect(()=>api.validatePublicMetadata({...publicValue,name:'🦄'.repeat(9)})).toThrow(/NAME/));
 it('rejects symbol over 13 bytes',()=>expect(()=>api.validatePublicMetadata({...publicValue,symbol:'S'.repeat(14)})).toThrow(/SYMBOL/));
 it('does not coerce showName',()=>expect(()=>api.validatePublicMetadata({...publicValue,showName:'true'})).toThrow(/METADATA/));
 it('requires bounded description',()=>expect(()=>api.validatePublicMetadata({...publicValue,description:'x'.repeat(2049)})).toThrow(/DESCRIPTION/));
 it.each(['SPWN\u202eNWPS','A\u0085B','A\u2066B'])('rejects C1 and bidi controls in token name %s',(name)=>expect(()=>api.validatePublicMetadata({...publicValue,name})).toThrow(/NAME/));
 it('canonicalizes object ordering for intent hashes',()=>expect(api.canonicalJson({b:1,a:{d:3,c:2}})).toBe('{"a":{"c":2,"d":3},"b":1}'));
 it('omits explicit undefined website so validated metadata stays canonicalizable',()=>{
  const { website: _omitted, ...withoutWebsite } = publicValue;
  const validated = api.validatePublicMetadata({ ...withoutWebsite, website: undefined });
  expect('website' in validated).toBe(false);
  expect(api.canonicalJson(validated)).toBe(api.canonicalJson(api.validatePublicMetadata(withoutWebsite)));
 });
 it('rejects sparse arrays, negative zero, cycles, and non-data or symbol properties in canonicalJson',()=>{
  const sparse: unknown[] = [1];
  sparse[2] = 3;
  expect(()=>api.canonicalJson(sparse)).toThrow(/NON_CANONICAL_VALUE/);
  expect(()=>api.canonicalJson(-0)).toThrow(/NON_CANONICAL_NUMBER/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  expect(()=>api.canonicalJson(cyclic)).toThrow(/NON_CANONICAL_VALUE/);
  let getterCalled = false;
  const withGetter = Object.defineProperty({}, 'a', { enumerable: true, get() { getterCalled = true; return 1; } });
  expect(()=>api.canonicalJson(withGetter)).toThrow(/NON_CANONICAL_VALUE/);
  expect(getterCalled).toBe(false);
  const withSymbol = { a: 1, [Symbol('hidden')]: 2 };
  expect(()=>api.canonicalJson(withSymbol)).toThrow(/NON_CANONICAL_VALUE/);
  const withNonEnum = Object.defineProperty({ a: 1 }, 'hidden', { value: 2, enumerable: false });
  expect(()=>api.canonicalJson(withNonEnum)).toThrow(/NON_CANONICAL_VALUE/);
 });
 it('hashes exact immutable bytes',async()=>expect(await api.sha256('abc')).toBe('sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'));
 it.each(['https://0x7f.0.0.1../x','https://0177.0.0.1../x','https://example.com../x','https://foo..bar/x','https://.example.com/x','https://a.-b.com/x','https://assets.example.org/x?','https://assets.example.org/x#'])('rejects malformed host or bare delimiter URL %s',(image)=>expect(()=>api.validatePublicMetadata({...publicValue,image})).toThrow(/INVALID_PUBLIC_URL/));
 it.each(['https:assets.example.org/image.png','https:/assets.example.org/image.png','https:///assets.example.org/image.png','https:\\\\assets.example.org/image.png','https://assets.example.org\\image.png'])('rejects non-canonical HTTPS scheme separator or backslash URL %s',(image)=>expect(()=>api.validatePublicMetadata({...publicValue,image})).toThrow(/INVALID_PUBLIC_URL/));
});
