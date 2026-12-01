import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {indexLocalResearchDelivery,localResearchCapacity,prepareLocalResearchCapacity} from '../src/core/research-local-capacity.mjs';

const ep=id=>({project_ref:'project',room_ref:id});
const ns=id=>JSON.stringify(['project',id]);
const owner='local-workspace';
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'local-capacity-'));
  let db,sql;
  function open(){
    db=new DatabaseSync(join(dir,'store.sqlite'));
    sql={exec:(q,...p)=>db.prepare(q).all(...p)};
    db.exec(`CREATE TABLE IF NOT EXISTS research_thread_v1(ns TEXT,thread TEXT,body TEXT,PRIMARY KEY(ns,thread));
      CREATE TABLE IF NOT EXISTS research_outbox_v1(ns TEXT,id TEXT,thread TEXT,seq INTEGER,target TEXT,packet TEXT,state TEXT,attempts INTEGER,PRIMARY KEY(ns,id),UNIQUE(ns,thread,seq));
      CREATE TABLE IF NOT EXISTS research_inbox_v1(ns TEXT,id TEXT,coordinator TEXT,thread TEXT,seq INTEGER,packet TEXT,PRIMARY KEY(ns,id));
      CREATE TABLE IF NOT EXISTS research_workspace_consents_v1(ns TEXT,ref TEXT,decision TEXT,body TEXT,PRIMARY KEY(ns,ref));`);
  }
  open();t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  function add(i,{source='main',target='author',expires=2000,threadState='decline',state='delivered',attempts=1,inbox=true,consent=true,wrongPacket=false,wrongConsent=false}={}){
    const id='delivery-'+i,thread='thread-'+i,ref='grant-'+i,decision='decision-'+i,digest='digest-'+i;
    const packet=JSON.stringify({delivery_id:id,envelope_sha256:digest,envelope:{thread_id:thread,expires_at_ms:expires,grant:{ref},disclosure:{decision_ref:decision}}});
    const body=JSON.stringify({envelope_sha256:wrongConsent?'unmatched':digest,grant:{coordinator:ep(source),thread_id:thread,expires_at_ms:expires},disclosure:{expires_at_ms:expires}});
    if(threadState!==null)db.prepare('INSERT INTO research_thread_v1 VALUES(?,?,?)').run(ns(source),thread,JSON.stringify({state:threadState}));
    db.prepare('INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?)').run(ns(source),id,thread,1,ns(target),packet,state,attempts);
    if(inbox)db.prepare('INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)').run(ns(target),id,ns(source),thread,1,wrongPacket?packet+' ':packet);
    if(consent)db.prepare('INSERT INTO research_workspace_consents_v1 VALUES(?,?,?,?)').run(owner,ref,decision,body);
  }
  function advance(kind,room){
    const scope=kind==='consent'?owner:ns(room);
    prepareLocalResearchCapacity(sql,[[kind,scope]]);
    return db.prepare('SELECT complete FROM research_capacity_cursor_v1 WHERE kind=? AND ns=?').get(kind,scope).complete;
  }
  function count(kind,room,now){return localResearchCapacity(sql,kind,kind==='consent'?owner:ns(room),now);}
  function migrate(kind,room){while(!advance(kind,room)){}}
  function index(i){
    indexLocalResearchDelivery(sql,owner,ns('main'),{delivery_id:'delivery-'+i,envelope:{
      thread_id:'thread-'+i,target:ep('author'),grant:{ref:'grant-'+i}}},false);
  }
  return {add,count,advance,migrate,index,connection:()=>new DatabaseSync(join(dir,'store.sqlite')),reopen(){db.close();open();},get db(){return db;}};
}

test('expired terminal acknowledged originals release outbox, recipient and consent admission capacity, retaining every row',t=>{
  const f=fixture(t);
  for(let i=0;i<512;i++)f.add(i,{source:i<256?'main':'other'});
  for(let i=512;i<1024;i++)f.add(i,{source:'main',target:'third'});
  for(const [kind,room] of [['outbox','main'],['outbox','other'],['inbox','author'],['inbox','third'],['consent',null]])f.migrate(kind,room);
  assert.equal(f.count('inbox','author',1999),512);
  assert.equal(f.count('consent',null,1999),1024);
  assert.equal(f.count('outbox','main',1999),768);
  f.reopen();
  for(const [kind,room] of [['outbox','main'],['outbox','other'],['inbox','author'],['inbox','third'],['consent',null]])assert.equal(f.count(kind,room,2000),0);
  for(const table of ['research_outbox_v1','research_inbox_v1','research_workspace_consents_v1','research_thread_v1'])assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM '+table).get().n,1024);
  f.add(1024,{expires:4000,threadState:'requested'});f.index(1024);
  assert.equal(f.count('outbox','main',2000),1);assert.equal(f.count('inbox','author',2000),1);assert.equal(f.count('consent',null,2000),1);
});

test('unknown or incomplete original, nonterminal thread, future expiry and malformed time retain capacity',t=>{
  const f=fixture(t);
  f.add(1,{state:'leased'});
  f.add(2,{state:'blocked'});
  f.add(3,{state:'stopped_local',attempts:1,inbox:false});
  f.add(4,{threadState:'accepted'});
  f.add(5,{threadState:null});
  f.add(6,{expires:4000});
  f.add(7,{expires:null});
  f.add(8,{state:'delivered',attempts:0});
  f.add(9,{state:'stopped_local',attempts:0,inbox:false,threadState:'cancel'});
  for(const [kind,room] of [['outbox','main'],['inbox','author'],['consent',null]])f.migrate(kind,room);
  assert.equal(f.count('outbox','main',2000),8);
  assert.equal(f.count('inbox','author',2000),7);
  assert.equal(f.count('consent',null,2000),8);
});

test('unmatched recipient packet or consent is not retired by a different original',t=>{
  const f=fixture(t);
  f.add(1,{wrongPacket:true});f.add(2,{wrongConsent:true});
  f.add(3);
  f.db.prepare('DELETE FROM research_outbox_v1 WHERE id=?').run('delivery-3');
  f.reopen();
  for(const [kind,room] of [['outbox','main'],['inbox','author'],['consent',null]])f.migrate(kind,room);
  assert.equal(f.count('outbox','main',2000),0);
  assert.equal(f.count('inbox','author',2000),2);
  assert.equal(f.count('consent',null,2000),2);
  assert.throws(()=>f.count('unknown','main',2000),/RESEARCH_CAPACITY_SCOPE/);
  assert.throws(()=>f.count('outbox','main',NaN),/RESEARCH_CAPACITY_SCOPE/);
});


test('legacy backfill resumes after restart, charges trailing unknowns and includes interleaved inserts on either side of its cursor',t=>{
  const f=fixture(t);
  for(let i=1000;i<1160;i++)f.add(i);
  assert.equal(f.advance('outbox','main'),0);
  assert.equal(f.count('outbox','main',2000),96);
  f.reopen();
  f.add(10,{state:'leased'});f.index(10);
  f.add(2000,{state:'blocked'});f.index(2000);
  assert.equal(f.count('outbox','main',2000),98);
  assert.equal(f.advance('outbox','main'),0);
  assert.equal(f.count('outbox','main',2000),34);
  f.reopen();f.migrate('outbox','main');
  assert.equal(f.count('outbox','main',2000),2);
});


test('capacity changes serialize with the original and repeated retirement cannot credit a slot twice',t=>{
  const f=fixture(t);
  f.add(1,{threadState:'requested'});
  f.migrate('outbox','main');
  const peer=f.connection();t.after(()=>peer.close());
  const peerSql={exec:(q,...p)=>peer.prepare(q).all(...p)};
  const peerCount=()=>localResearchCapacity(peerSql,'outbox',ns('main'),2000);
  function retire(){
    f.db.exec('BEGIN IMMEDIATE');
    f.db.prepare('UPDATE research_thread_v1 SET body=? WHERE ns=? AND thread=?').run('{"state":"cancel"}',ns('main'),'thread-1');
    f.index(1);
  }
  retire();
  assert.equal(f.count('outbox','main',2000),0);
  assert.equal(peerCount(),1);
  assert.throws(()=>peer.exec('BEGIN IMMEDIATE'),/locked/);
  f.db.exec('ROLLBACK');assert.equal(peerCount(),1);
  retire();f.db.exec('COMMIT');assert.equal(peerCount(),0);
  f.index(1);assert.equal(peerCount(),0);
  assert.equal(peer.prepare("SELECT COUNT(*) AS n FROM research_capacity_v1 WHERE kind='outbox'").get().n,1);
});


test('on re-upgrade, earlier owner writes charge new obligations and retire prior slots only against the original evidence',t=>{
  const f=fixture(t),scopes=[['outbox','main'],['inbox','author'],['consent',null]];
  f.add(1,{threadState:'requested'});
  for(const [kind,room] of scopes){f.migrate(kind,room);assert.equal(f.count(kind,room,2000),1);}
  // Earlier code commits new consent/originals and a terminal transition
  // without writing any secondary accounting tables.
  f.add(2,{state:'leased'});f.add(3,{wrongPacket:true});f.add(4,{wrongConsent:true});
  f.db.prepare('UPDATE research_thread_v1 SET body=? WHERE thread=?').run('{"state":"cancel"}','thread-1');
  f.reopen();
  for(const [kind,room] of scopes)f.migrate(kind,room);
  assert.deepEqual(scopes.map(([kind,room])=>f.count(kind,room,2000)),[1,2,2]);
});
