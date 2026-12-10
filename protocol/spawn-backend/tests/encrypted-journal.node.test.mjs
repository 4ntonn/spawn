import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import vm from 'node:vm';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EncryptedRoomMemory } from '../src/backroom-privacy/encrypted-journal.ts';

// Reference-only copy of the pinned Rings canonicalJson algorithm. Production
// composition injects the actual qualified SDK function, not this test helper.
function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) throw Error('invalid_canonical_value');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sentinel = 'SYNTHETIC_PRIVATE_SENTINEL';
const lesson = new TextEncoder().encode(sentinel);
const scope = {room:{owner_id:'owner',project_id:'project',room_id:'room'},audience:{kind:'shared'},checkpoint:{roomId:'a'.repeat(64),uniqueAddress:'b'.repeat(64),stateCommitment:'c'.repeat(64),revision:'1'},content_commitment:hash(lesson)};
const actor = 'resident';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'encrypted-journal-'));
  const file = join(dir,'fixture.sqlite');
  let db, active = 'epoch-1', allowed = true, history = new Set(), afterGet, afterPut, afterDecode;
  const keys = new Map();
  for (const ref of ['epoch-1','epoch-2']) keys.set(ref,await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']));
  function reopen() {
    db?.close(); db = new DatabaseSync(file);
    db.exec('CREATE TABLE IF NOT EXISTS private_backroom_blobs(object_key TEXT PRIMARY KEY,etag TEXT NOT NULL,ciphertext TEXT NOT NULL)');
  }
  reopen(); t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const blobs = {
    async put(key, bytes) {
      const etag = hash(bytes); assert.equal(key,`private-backrooms/${etag}`);
      db.prepare('INSERT OR IGNORE INTO private_backroom_blobs VALUES(?,?,?)').run(key,etag,Buffer.from(bytes).toString('base64'));
      afterPut?.(); return {key,etag,version:etag};
    },
    async get(ref) {
      const row = db.prepare('SELECT etag,ciphertext FROM private_backroom_blobs WHERE object_key=?').get(ref.key);
      assert.equal(row.etag,ref.etag); afterGet?.();
      return {bytes:new Uint8Array(Buffer.from(row.ciphertext,'base64')),etag:row.etag,version:row.etag};
    },
  };
  const resolver = {
    async resolve(request, who, action, retained) {
      if (!allowed || who !== actor || canonical(request) !== canonical(scope)) throw Error('DENIED');
      const ref = action === 'write' ? active : retained;
      if (ref !== active && !history.has(ref)) throw Error('DENIED');
      const key = keys.get(ref); if (!key) throw Error('DENIED');
      return {key_ref:ref,key};
    },
  };
  const codec = {async decodeAndVerify(bytes,expected){assert.equal(hash(bytes),expected.content_commitment);afterDecode?.();return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}};
  const memory = ()=>new EncryptedRoomMemory(blobs,resolver,codec,canonical);
  return {memory,reopen,db:()=>db,file,rotate:()=>{active='epoch-2';},revoke:()=>{allowed=false;},rejoin:()=>{allowed=true;history.clear();},allowHistory:()=>history.add('epoch-1'),onGet:fn=>afterGet=fn,onPut:fn=>afterPut=fn,onDecode:fn=>afterDecode=fn,keys};
}

test('existing v1 AES-GCM AAD and ciphertext are compatible, and restart recovers exact bytes',async t=>{
  const f=await fixture(t), record=await f.memory().write(actor,scope,lesson);
  assert.equal(record.version,'spawn.encrypted-backroom-memory.v1');
  const row=f.db().prepare('SELECT ciphertext FROM private_backroom_blobs').get();
  const bytes=Buffer.from(row.ciphertext,'base64');
  const raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(record.iv_base64,'base64'),additionalData:new TextEncoder().encode(canonical({version:record.version,scope,key_ref:record.key_ref}))},f.keys.get(record.key_ref),bytes);
  assert.deepEqual(new Uint8Array(raw),lesson);
  assert.equal(readFileSync(f.file).includes(Buffer.from(sentinel)),false);
  f.reopen();assert.equal(await f.memory().read(actor,scope,record),sentinel);
});
test('wrong project, audience, checkpoint and actor never release bytes',async t=>{
  const f=await fixture(t), r=await f.memory().write(actor,scope,lesson);
  for (const altered of [{...scope,room:{...scope.room,project_id:'other'}},{...scope,audience:{kind:'agent',agent_id:'other'}},{...scope,checkpoint:{...scope.checkpoint,revision:'2'}}]) await assert.rejects(f.memory().read(actor,altered,r),/SCOPE_CHANGED/);
  await assert.rejects(f.memory().read('other',scope,r),/DENIED/);
});
test('removed member and rejoin do not imply history; explicit history leaves old receipt intact',async t=>{
  const f=await fixture(t), r=await f.memory().write(actor,scope,lesson), original=structuredClone(r);
  f.rotate();f.revoke();await assert.rejects(f.memory().read(actor,scope,r),/DENIED/);
  await assert.rejects(f.memory().write(actor,scope,lesson),/DENIED/);
  f.rejoin();await assert.rejects(f.memory().read(actor,scope,r),/DENIED/);
  const next=await f.memory().write(actor,scope,lesson);assert.equal(next.key_ref,'epoch-2');assert.notEqual(r.object.key,next.object.key);
  f.allowHistory();f.reopen();assert.equal(await f.memory().read(actor,scope,r),sentinel);assert.deepEqual(r,original);
});
test('revocation while fetching retained ciphertext fails closed before decryption',async t=>{
  const f=await fixture(t), r=await f.memory().write(actor,scope,lesson);
  f.onGet(f.revoke);f.onDecode(()=>assert.fail('revoked ciphertext must not reach the decoder'));
  await assert.rejects(f.memory().read(actor,scope,r),/DENIED/);
});
test('revocation while decoding fails closed before disclosure',async t=>{
  const f=await fixture(t), r=await f.memory().write(actor,scope,lesson);
  f.onDecode(f.revoke);await assert.rejects(f.memory().read(actor,scope,r),/DENIED/);
});
test('rotation before blob write produces no retained ciphertext',async t=>{
  const f=await fixture(t);f.onDecode(f.rotate);
  await assert.rejects(f.memory().write(actor,scope,lesson),/KEY_CHANGED/);
  assert.equal(f.db().prepare('SELECT count(*) AS n FROM private_backroom_blobs').get().n,0);
});
test('rotation during write prevents publication of stale-key reference',async t=>{
  const f=await fixture(t);f.onPut(f.rotate);
  await assert.rejects(f.memory().write(actor,scope,lesson),/KEY_CHANGED/);
  // Only uncommitted ciphertext can be orphaned; no plaintext or acceptance record.
  assert.equal(f.db().prepare('SELECT count(*) AS n FROM private_backroom_blobs').get().n,1);
  assert.equal(readFileSync(f.file).includes(Buffer.from(sentinel)),false);
});
test('tampered ciphertext and substituted locator refuse without a plaintext fallback',async t=>{
  const f=await fixture(t),r=await f.memory().write(actor,scope,lesson);
  await assert.rejects(f.memory().read(actor,scope,{...r,object:{...r.object,key:'private-backrooms/'+ 'd'.repeat(64)}}),/OBJECT_CHANGED/);
  const row=f.db().prepare('SELECT ciphertext FROM private_backroom_blobs').get(), bytes=Buffer.from(row.ciphertext,'base64');bytes[0]^=1;
  f.db().prepare('UPDATE private_backroom_blobs SET ciphertext=?').run(bytes.toString('base64'));
  await assert.rejects(f.memory().read(actor,scope,r),/OBJECT_CHANGED/);
});
test('write and read reject detached, out-of-bounds resized, revoked Proxy, and forged oversized subclass bytes while accepting cross-realm Uint8Array',async t=>{
  const f=await fixture(t);

  const ab=new ArrayBuffer(lesson.byteLength);const detached=new Uint8Array(ab);ab.transfer();
  const rab=new ArrayBuffer(lesson.byteLength,{maxByteLength:lesson.byteLength+16});const oob=new Uint8Array(rab,0,lesson.byteLength);rab.resize(2);
  const {proxy:revoked,revoke}=Proxy.revocable(new Uint8Array(lesson),{});revoke();
  class ForgedOversized extends Uint8Array { get byteLength(){ return lesson.byteLength; } }

  for (const bad of [detached,oob,revoked,new ForgedOversized(131_073),new Uint16Array([1,2])]) {
    await assert.rejects(f.memory().write(actor,scope,bad),/PRIVATE_ROOM_MEMORY_SIZE_INVALID/);
  }

  const crossLesson=vm.runInNewContext(`new Uint8Array(${JSON.stringify([...lesson])})`);
  const record=await f.memory().write(actor,scope,crossLesson);

  const row=f.db().prepare('SELECT etag,ciphertext FROM private_backroom_blobs WHERE object_key=?').get(record.object.key);
  const cipherBytes=new Uint8Array(Buffer.from(row.ciphertext,'base64'));
  const crossCipher=vm.runInNewContext(`new Uint8Array(${JSON.stringify([...cipherBytes])})`);

  let returnedBytes=crossCipher;
  const customBlobs={
    async put(){ throw Error('unused'); },
    async get(){ return {bytes:returnedBytes,etag:row.etag,version:row.etag}; },
  };
  const customMem=new EncryptedRoomMemory(customBlobs,{
    async resolve(_req,_who,_action,ref){ return {key_ref:ref,key:f.keys.get(ref)}; },
  },{
    async decodeAndVerify(bytes,expected){ assert.equal(hash(bytes),expected.content_commitment); return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); },
  },canonical);

  assert.equal(await customMem.read(actor,scope,record),sentinel);

  const rabRead=new ArrayBuffer(record.ciphertext_bytes,{maxByteLength:record.ciphertext_bytes+16});
  const oobRead=new Uint8Array(rabRead,0,record.ciphertext_bytes);rabRead.resize(2);
  const {proxy:revokedRead,revoke:revokeRead}=Proxy.revocable(new Uint8Array(cipherBytes),{});revokeRead();
  class ForgedCipher extends Uint8Array { get byteLength(){ return record.ciphertext_bytes; } }

  for (const badRead of [detached,oobRead,revokedRead,new ForgedCipher(record.ciphertext_bytes+64)]) {
    returnedBytes=badRead;
    await assert.rejects(customMem.read(actor,scope,record),/PRIVATE_ROOM_MEMORY_OBJECT_CHANGED/);
  }
});
