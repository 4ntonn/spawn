import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { deliverCorrection, mapCorrection, correctionFenceAllows } from '../src/backroom-privacy/knowledge-correction-delivery.ts';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const recipient = {ownerId:'owner-b',projectId:'project-b',childId:'child-b'};
const target=hash('source'), alias=hash('source-alias'), derived=hash('derived'), leaf=hash('leaf'), unrelated=hash('unrelated');
const graph = [{revision:target,aliases:[alias],dependsOn:[]},{revision:derived,aliases:[],dependsOn:[alias]},{revision:leaf,aliases:[],dependsOn:[derived]},{revision:unrelated,aliases:[],dependsOn:[]}];
const bytes = Buffer.from(JSON.stringify({noticeId:'notice-1',target:alias,kind:'retracted'}));
const packet = {deliveryId:'delivery-1',recipient,noticeDigest:hash(bytes),noticeBytes:bytes};
const key = scope => JSON.stringify([scope.ownerId,scope.projectId,scope.childId]);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'correction-delivery-'));
  let queue,receiver,clock=100,loseDispatch=false,loseComplete=false,wrongReceipt=false,denyReceipt=false,corrupt=false,revoked=false,stale=false;
  let sends=0;
  const open=()=>{
    queue=new DatabaseSync(join(dir,'sender.db'));receiver=new DatabaseSync(join(dir,'recipient.db'));
    queue.exec('CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,scope TEXT,digest TEXT,bytes BLOB,state TEXT,fence INTEGER,until_ms INTEGER,receipt TEXT);');
    receiver.exec('CREATE TABLE IF NOT EXISTS originals(id TEXT PRIMARY KEY,scope TEXT,digest TEXT,receipt TEXT); CREATE TABLE IF NOT EXISTS quarantine(scope TEXT,revision TEXT,PRIMARY KEY(scope,revision));');
  };
  open();queue.prepare('INSERT INTO outbox VALUES(?,?,?,?,?,?,?,?)').run(packet.deliveryId,key(recipient),packet.noticeDigest,bytes,'queued',0,0,null);
  t.after(()=>{queue.close();receiver.close();rmSync(dir,{recursive:true,force:true});});
  const row=()=>queue.prepare('SELECT * FROM outbox WHERE id=?').get(packet.deliveryId);
  function owns(c){const r=row();return r.state==='leased'&&String(r.fence)===c.fence&&r.until_ms>clock&&r.scope===key(c.packet.recipient)&&r.digest===c.packet.noticeDigest;}
  function update(c,state,receipt=null){if(!owns(c))return false;queue.prepare('UPDATE outbox SET state=?,receipt=? WHERE id=?').run(state,receipt&&JSON.stringify(receipt),c.packet.deliveryId);return true;}
  const port={async claim(){
    const r=row();if(r.state!=='queued'&&!(r.state==='leased'&&r.until_ms<=clock))return null;
    queue.prepare('UPDATE outbox SET state=?,fence=fence+1,until_ms=? WHERE id=?').run('leased',clock+10,r.id);
    return {fence:String(r.fence+1),packet:{...packet,noticeBytes:corrupt?Buffer.from('changed'):new Uint8Array(r.bytes)}};
  },async dispatch(c){
    if(!owns(c)||revoked)throw Error('not authorized');sends++;
    const p=c.packet, notice=JSON.parse(Buffer.from(p.noticeBytes).toString());
    assert.equal(p.noticeDigest,hash(p.noticeBytes));assert.equal(key(p.recipient),key(recipient));
    let receipt;receiver.exec('BEGIN IMMEDIATE');
    try {
      const prior=receiver.prepare('SELECT * FROM originals WHERE id=?').get(p.deliveryId);
      if(prior){assert.equal(prior.scope,key(p.recipient));assert.equal(prior.digest,p.noticeDigest);receipt=JSON.parse(prior.receipt);}
      else {
        const mapped=mapCorrection(graph,notice.target);assert.equal(mapped.state,'resolved');
        for(const pin of mapped.affected)receiver.prepare('INSERT OR IGNORE INTO quarantine VALUES(?,?)').run(key(p.recipient),pin);
        receipt={deliveryId:p.deliveryId,recipient:p.recipient,noticeDigest:p.noticeDigest,outcome:'recorded',receiptDigest:hash('fixture-authority:'+p.noticeDigest)};
        receiver.prepare('INSERT INTO originals VALUES(?,?,?,?)').run(p.deliveryId,key(p.recipient),p.noticeDigest,JSON.stringify(receipt));
      }
      receiver.exec('COMMIT');
    }catch(e){receiver.exec('ROLLBACK');throw e;}
    if(loseDispatch){loseDispatch=false;throw Error('lost dispatch acknowledgement');}
    if(stale){clock+=11;stale=false;}
    return wrongReceipt?{...receipt,recipient:{...recipient,ownerId:'wrong'}}:receipt;
  },async authenticate(c,r){const old=receiver.prepare('SELECT receipt FROM originals WHERE id=?').get(c.packet.deliveryId);return !denyReceipt&&!!old&&JSON.stringify(r)===old.receipt;},
  async complete(c,r){const ok=update(c,'recorded',r);if(loseComplete){loseComplete=false;throw Error('lost completion acknowledgement');}return ok;},
  async retry(c){return update(c,'queued');},async hold(c){return update(c,'held');}};
  return {port,row,reopen(){queue.close();receiver.close();open();},count:()=>receiver.prepare('SELECT count(*) n FROM originals').get().n,blocked:()=>receiver.prepare('SELECT revision FROM quarantine WHERE scope=? ORDER BY revision').all(key(recipient)).map(r=>r.revision),sends:()=>sends,loseDispatch:()=>{loseDispatch=true;},loseComplete:()=>{loseComplete=true;},wrongReceipt:()=>{wrongReceipt=true;},denyReceipt:()=>{denyReceipt=true;},corrupt:()=>{corrupt=true;},revoke:()=>{revoked=true;},expire:()=>{stale=true;}};
}
test('recorded delivery atomically quarantines transitive aliases, does not touch unrelated revision',async t=>{const f=fixture(t);assert.equal(await deliverCorrection(f.port),'recorded');assert.deepEqual(f.blocked(),[target,alias,derived,leaf].sort());assert.equal(f.count(),1);assert.equal(await deliverCorrection(f.port),'idle');assert.equal(f.sends(),1);});
test('lost receiver acknowledgement recovers same original after both databases reopen',async t=>{const f=fixture(t);f.loseDispatch();assert.equal(await deliverCorrection(f.port),'retry');assert.equal(f.count(),1);f.reopen();assert.equal(await deliverCorrection(f.port),'recorded');assert.equal(f.count(),1);assert.equal(f.sends(),2);assert.equal(f.row().state,'recorded');});
test('lost sender completion acknowledgement does not retry a committed completion',async t=>{const f=fixture(t);f.loseComplete();assert.equal(await deliverCorrection(f.port),'unknown');f.reopen();assert.equal(f.row().state,'recorded');assert.equal(await deliverCorrection(f.port),'idle');assert.equal(f.sends(),1);});
test('expired lease cannot finalize; next fence recovers receiver original',async t=>{const f=fixture(t);f.expire();assert.equal(await deliverCorrection(f.port),'stale');assert.equal(f.row().state,'leased');f.reopen();assert.equal(await deliverCorrection(f.port),'recorded');assert.equal(f.count(),1);assert.equal(f.row().fence,2);});
test('wrong recipient receipt cannot finalize',async t=>{const f=fixture(t);f.wrongReceipt();assert.equal(await deliverCorrection(f.port),'retry');assert.equal(f.row().state,'queued');});
test('matching fields without authenticated receipt cannot finalize',async t=>{const f=fixture(t);f.denyReceipt();assert.equal(await deliverCorrection(f.port),'retry');assert.equal(f.row().state,'queued');});
test('corrupt retained bytes are held without sending or overwriting',async t=>{const f=fixture(t);f.corrupt();assert.equal(await deliverCorrection(f.port),'held');assert.equal(f.sends(),0);assert.equal(f.row().digest,packet.noticeDigest);});
test('revocation before dispatch prevents receipt or disclosure',async t=>{const f=fixture(t);f.revoke();assert.equal(await deliverCorrection(f.port),'retry');assert.equal(f.count(),0);assert.equal(f.sends(),0);});
test('incomplete or ambiguous lineage never asserts unaffected safety',()=>{for(const g of [[...graph,{revision:hash('missing'),aliases:[],dependsOn:[hash('absent')]}],[...graph,{revision:hash('duplicate'),aliases:[alias],dependsOn:[]}],[{revision:target,aliases:[],dependsOn:[derived]},{revision:derived,aliases:[],dependsOn:[target]}]])assert.deepEqual(mapCorrection(g,target),{state:'unknown'});assert.deepEqual(mapCorrection(graph,hash('unknown')),{state:'unknown'});});
test('current exact correction fence required; unknown, blocked and mismatched status fail closed',()=>{const fence={scope:recipient,candidate:derived,epoch:5,sources:[alias,target].sort()};const current={...fence,state:'current'};assert.equal(correctionFenceAllows(fence,current),true);for(const status of [null,{...current,state:'unknown'},{...current,state:'blocked'},{...current,epoch:4},{...current,candidate:leaf},{...current,scope:{...recipient,projectId:'other'}},{...current,sources:[target]},{...current,sources:[...current.sources].reverse()}])assert.equal(correctionFenceAllows(fence,status),false);});

test('an undelivered authoritative correction or unavailable authority denies new reuse before local quarantine',async t=>{
  const f=fixture(t);
  const expected={scope:recipient,candidate:leaf,epoch:1,sources:[alias,target].sort()};
  // Fixture authority sees the queued retraction before the recipient receives it.
  // This models a live current-rights check, not a cache of a local accepted receipt.
  const currentStatus=(reachable=true)=>reachable?{...expected,state:f.row().state==='recorded'?'blocked':'unknown'}:null;
  assert.deepEqual(f.blocked(),[]);
  assert.equal(correctionFenceAllows(expected,currentStatus()),false);
  assert.equal(correctionFenceAllows(expected,currentStatus(false)),false);
  assert.equal(await deliverCorrection(f.port),'recorded');
  f.reopen();
  assert.equal(correctionFenceAllows(expected,currentStatus()),false);
  assert.ok(f.blocked().includes(leaf));
});
test('over-cap alias graph is not treated as complete',()=>{
  const records=Array.from({length:257},(_,i)=>({revision:hash('record:'+i),aliases:Array.from({length:128},(_,j)=>hash('alias:'+i+':'+j)),dependsOn:[]}));
  assert.deepEqual(mapCorrection(records,records[0].revision),{state:'unknown'});
});
