import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PrivateEngineeringCoordination} from '../src/core/private-engineering-coordination.mjs';
const canonical=v=>v===null||typeof v==='string'||typeof v==='boolean'||typeof v==='number'?JSON.stringify(v):Array.isArray(v)?'['+v.map(canonical).join(',')+']':'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
const H=v=>'sha256:'+createHash('sha256').update(typeof v==='string'?v:canonical(v)).digest('hex');
const engineering={owner_id:'engineering-owner',project_id:'engineering-project',room_id:'engineering-room',room_revision:3};
const coordinator={owner_id:'dot-owner',project_id:'dot-project',installation_id:'dot-installation',bot_id:'dot-bot',client_id:'dot-client',grant_epoch:1,room_policy_revision:2,room_id:'dot-room'};
const executor={owner_id:engineering.owner_id,project_id:engineering.project_id,installation_id:'codex-installation',bot_id:'codex-bot',client_id:'codex-client',grant_epoch:2,room_policy_revision:4,room_id:engineering.room_id};
const scope=p=>({owner_id:p.owner_id,project_id:p.project_id});
const brief='Benchmark synthetic retained messages; test-only PR.';
const terms={version:'spawn.private-engineering-coordination.v1',task_ref:'m2-pilot',engineering,coordinator,executor,repository:'example/spawn',commit:'a'.repeat(40),brief_sha256:H(brief),delivery_ms:60000,expires_at_ms:200000};
const scopes=['jobs:read_assigned','jobs:accept','jobs:progress','jobs:submit','artifacts:write_job'];
function fixture(t,expectedBrief=brief){
  const dir=mkdtempSync(join(tmpdir(),'engineering-coordination-'));let db,sql,store,depth=0,now=1000,room={...scope(engineering),room_id:engineering.room_id,revision:3,visibility:'private',kind:'coding'},creates=0,failAfterCreate=false,mutateAfterCreate=null;
  const owners=new Map([['engineering-session',scope(engineering)],['dot-owner-session',scope(coordinator)],['other-session',{owner_id:'other',project_id:'other'}]]);
  const installations=new Map([[coordinator.installation_id,{...coordinator,state:'active',room_ids:[coordinator.room_id],scopes:['engineering:coordinate'],expires_at_ms:300000}],[executor.installation_id,{...executor,state:'active',room_ids:[executor.room_id],scopes,expires_at_ms:300000}]]);
  const principal={...coordinator,grant_id:coordinator.installation_id,room_ids:[coordinator.room_id],job_ids:[],scopes:['engineering:coordinate'],expires_at_ms:5000};
  const bearers=new Map([['dot-token',principal]]);
  const ports={owner:s=>owners.get(s),principal:s=>bearers.get(s),room:(owner,id)=>owner.owner_id===room.owner_id&&owner.project_id===room.project_id&&id===room.room_id?room:null,installation:(owner,id)=>{const i=installations.get(id);return i&&owner.owner_id===i.owner_id&&owner.project_id===i.project_id?i:null}};
  function open(){
    db=new DatabaseSync(join(dir,'db.sqlite'));sql={exec:(q,...p)=>db.prepare(q).all(...p)};
    const atomic=fn=>{if(depth)return fn();depth++;db.exec('BEGIN IMMEDIATE');try{const v=fn();db.exec('COMMIT');return v}catch(e){db.exec('ROLLBACK');throw e}finally{depth--}};
    db.exec('CREATE TABLE IF NOT EXISTS fixture_assignments(id TEXT PRIMARY KEY,body TEXT NOT NULL)');
    // Native-shaped port with same original ID/hash and transaction semantics;
    // this is NOT the actual OwnerAssignmentStore, AuthVault or Workerd.
    const assignments={view(a){return {...a,availability:a.state==='queued'&&a.deadline_at_ms<=now?'expired':a.state}},read(id){const r=db.prepare('SELECT body FROM fixture_assignments WHERE id=?').get(id);return r&&JSON.parse(r.body)},create(owner,install,r,key,input){return atomic(()=>{
      assert.deepEqual(owner,scope(engineering));assert.equal(install.installation_id,executor.installation_id);assert.equal(r.visibility,'private');assert.equal(input.brief,`Repository: ${terms.repository}\nCommit: ${terms.commit}\n\n${expectedBrief}`);
      const assignment_id='owner_assignment_'+H([owner.owner_id,owner.project_id,key]).slice(7);const old=this.read(assignment_id);if(old)return old;
      const immutable={schema:'spawn.owner-assignment.v1',kind:'owner_assignment',assignment_id,...owner,room_id:r.room_id,room_revision:r.revision,installation_id:install.installation_id,bot_id:install.bot_id,grant_epoch:install.grant_epoch,brief:input.brief,brief_hash:H(input.brief).slice(7),input_manifest_hashes:[],created_at_ms:now,deadline_at_ms:now+input.delivery_ms};
      const a={...immutable,assignment_hash:H(immutable).slice(7),revision:1,state:'queued',last_progress:{message:'PRIVATE_SENTINEL'},submission:{manifest:'PRIVATE_SENTINEL'}};
      db.prepare('INSERT INTO fixture_assignments VALUES(?,?)').run(assignment_id,JSON.stringify(a));creates++;
      mutateAfterCreate?.();if(failAfterCreate)throw Error('INJECTED_FAILURE');return a;
    })}};
    store=new PrivateEngineeringCoordination({sql,atomic,canonicalJson:canonical,hash:H,ports,assignments,now:()=>now});
  }
  open();t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true})});
  function seedRetained(grantId, legacyBrief) {
    const row = JSON.parse(db.prepare('SELECT body FROM private_engineering_coordination_v1 WHERE id=?').get(grantId).body);
    assert.equal(row.state, 'requested');
    const taskKey = H([row.terms.version, scope(engineering), engineering.room_id, row.terms.task_ref]);
    const key = 'engineering.' + taskKey.slice(7);
    const assignment_id = 'owner_assignment_' + H([engineering.owner_id, engineering.project_id, key]).slice(7);
    const immutable = {
      schema: 'spawn.owner-assignment.v1', kind: 'owner_assignment', assignment_id,
      ...scope(engineering), room_id: engineering.room_id, room_revision: engineering.room_revision,
      installation_id: executor.installation_id, bot_id: executor.bot_id, grant_epoch: executor.grant_epoch,
      brief: legacyBrief, brief_hash: H(legacyBrief).slice(7), input_manifest_hashes: [],
      created_at_ms: now, deadline_at_ms: now + row.terms.delivery_ms,
    };
    const assignment_hash = H(immutable).slice(7);
    db.prepare('INSERT INTO fixture_assignments VALUES(?,?)').run(assignment_id, JSON.stringify({ ...immutable, assignment_hash, revision: 1, state: 'queued' }));
    row.original = { assignment_id, assignment_hash };
    row.state = 'dispatched';
    db.prepare('UPDATE private_engineering_coordination_v1 SET state=?,body=? WHERE id=?').run(row.state, canonical(row), grantId);
    return { grant_id: grantId, state: row.state, ...row.original };
  }
  return {get s(){return store},seedRetained,offer:(v=terms)=>store.offer('engineering-session',v),ready(){const g=this.offer();store.accept('dot-owner-session',g.grant_id);store.request('dot-token',g.grant_id);return g.grant_id},reopen(){db.close();open()},advance:n=>now+=n,renew(){bearers.delete('dot-token');bearers.set('renewed-token',{...principal,expires_at_ms:now+5000})},bearer:(key,patch)=>bearers.set(key,{...principal,...patch}),install:(id,patch)=>Object.assign(installations.get(id),patch),room:patch=>Object.assign(room,patch),count:()=>db.prepare('SELECT COUNT(*) n FROM fixture_assignments').get().n,creates:()=>creates,fail:v=>failAfterCreate=v,mutateAfterCreate:fn=>mutateAfterCreate=fn,tamper(id,patch){const a=JSON.parse(db.prepare('SELECT body FROM fixture_assignments WHERE id=?').get(id).body);db.prepare('UPDATE fixture_assignments SET body=? WHERE id=?').run(JSON.stringify({...a,...patch}),id)}};
}
test('bilateral consent, original native owner and separate coordinator, bounded receipt survives restart and renewed bearer',t=>{
  const f=fixture(t),g=f.offer();assert.equal(g.state,'offered');assert.throws(()=>f.s.request('dot-token',g.grant_id),/BILATERAL_REQUIRED/);assert.throws(()=>f.s.accept('engineering-session',g.grant_id),/OWNER/);assert.throws(()=>f.s.offer('dot-owner-session',terms),/OWNER/);
  f.s.accept('dot-owner-session',g.grant_id);assert.throws(()=>f.s.dispatch('engineering-session',g.grant_id,brief),/REQUEST_REQUIRED/);
  const r=f.s.request('dot-token',g.grant_id);assert.equal(r.state,'requested');assert.equal(f.count(),0);assert.throws(()=>f.s.dispatch('dot-owner-session',g.grant_id,brief),/OWNER/);assert.throws(()=>f.s.dispatch('engineering-session',g.grant_id,'changed'),/BRIEF_CHANGED/);
  f.reopen();const a=f.s.dispatch('engineering-session',g.grant_id,brief);assert.equal(a.state,'dispatched');assert.equal(f.count(),1);assert.equal(f.creates(),1);
  f.advance(5000);f.renew();f.reopen();assert.throws(()=>f.s.status('dot-token',g.grant_id),/COORDINATOR/);assert.deepEqual(f.s.request('renewed-token',g.grant_id),a);assert.deepEqual(f.s.dispatch('engineering-session',g.grant_id,brief),a);assert.equal(f.creates(),1);
  const status=f.s.status('renewed-token',g.grant_id);assert.equal(status.assignment_state,'queued');assert.deepEqual(Object.keys(status).sort(),['assignment_hash','assignment_id','assignment_state','grant_id','state']);assert.ok(!JSON.stringify(status).includes('PRIVATE_SENTINEL'));
});
test('task key cannot be silently repinned, wrong workspace or stale grant denied, private coding gate retained',t=>{
  const f=fixture(t),g=f.ready();assert.throws(()=>f.offer({...terms,commit:'b'.repeat(40)}),/TASK_CONFLICT/);
  for(const patch of [{owner_id:'other'},{project_id:'other'},{installation_id:'other'},{bot_id:'other'},{grant_id:'other'},{grant_epoch:2},{room_policy_revision:3},{room_ids:[engineering.room_id]},{job_ids:['foreign-job']},{scopes:[]},{expires_at_ms:1000}]){f.bearer('wrong',patch);assert.throws(()=>f.s.request('wrong',g),/COORDINATOR/)}
  f.room({visibility:'public'});assert.throws(()=>f.s.request('dot-token',g),/ROOM/);f.room({visibility:'private',kind:'research'});assert.throws(()=>f.s.dispatch('engineering-session',g,brief),/ROOM/);f.room({kind:'coding'});
  f.install(executor.installation_id,{grant_epoch:3});assert.throws(()=>f.s.dispatch('engineering-session',g,brief),/INSTALLATION/);assert.equal(f.count(),0);
});
test('revocation by either owner is permanent, current remote access stops but original remains',t=>{
  for(const side of ['engineering-session','dot-owner-session']){const f=fixture(t),g=f.ready(),a=f.s.dispatch('engineering-session',g,brief);assert.throws(()=>f.s.revoke('other-session',g),/OWNER/);assert.equal(f.s.revoke(side,g).state,'revoked');f.reopen();assert.throws(()=>f.s.request('dot-token',g),/REVOKED/);assert.throws(()=>f.s.status('dot-token',g),/REVOKED/);assert.throws(()=>f.s.dispatch('engineering-session',g,brief),/REVOKED/);assert.throws(()=>f.s.accept('dot-owner-session',g),/REVOKED/);assert.throws(()=>f.offer(),/REVOKED/);assert.equal(f.count(),1);assert.ok(a.assignment_id);}
});
test('create and journal share rollback, changed final authority prevents commit, exact retry creates one original',t=>{
  const f=fixture(t),g=f.ready();f.fail(true);assert.throws(()=>f.s.dispatch('engineering-session',g,brief),/INJECTED_FAILURE/);assert.equal(f.count(),0);f.fail(false);f.mutateAfterCreate(()=>f.room({revision:4}));assert.throws(()=>f.s.dispatch('engineering-session',g,brief),/ROOM/);assert.equal(f.count(),0);f.room({revision:3});f.mutateAfterCreate(null);f.reopen();const a=f.s.dispatch('engineering-session',g,brief);assert.equal(f.count(),1);assert.deepEqual(f.s.dispatch('engineering-session',g,brief),a);
  f.tamper(a.assignment_id,{brief:'foreign content'});assert.throws(()=>f.s.status('dot-token',g),/ASSIGNMENT_CHANGED/);
});
test('expired grant or insufficient remaining delivery window does not dispatch new work',t=>{
  const f=fixture(t),g=f.ready();f.advance(150000);f.renew();assert.throws(()=>f.s.dispatch('engineering-session',g,brief),/EXPIRY/);f.advance(50000);f.renew();assert.throws(()=>f.s.request('renewed-token',g),/EXPIRED/);assert.equal(f.count(),0);
});

test('source pins and approved task text must fit together in the native brief', t => {
  const f = fixture(t);
  const large = 'é'.repeat(8192);
  const { grant_id } = f.offer({...terms, brief_sha256: H(large)});
  f.s.accept('dot-owner-session', grant_id);
  f.s.request('dot-token', grant_id);
  assert.throws(() => f.s.dispatch('engineering-session', grant_id, large), /BRIEF_TOO_LARGE/);
  assert.equal(f.count(), 0);
});

test('only a package-relative reviewer entry can become part of the signed root', t => {
  const f = fixture(t);
  const selected = {entry_point: 'tests/transport.cjs', node_version: process.version};
  assert.throws(() => f.offer({...terms, review_verification: {...selected, entry_point: '../transport.cjs'}}), /PRIVATE_ENGINEERING_TERMS/);
  const approved = {...terms, review_verification: selected};
  assert.equal(f.offer(approved).grant_id, H(approved));
  assert.notEqual(H(terms), H(approved));
  f.reopen();
  assert.equal(f.offer(approved).grant_id, H(approved));
});

test('a brief that renders as nothing cannot dispatch, even when its hash matches the terms', t => {
  for (const blank of ['\u200b\u200d', '\u2800', '\u0301', '\ufe0f', '\u00ad\u2060', '\u{13430}']) {
    const f = fixture(t);
    const { grant_id } = f.offer({...terms, brief_sha256: H(blank)});
    f.s.accept('dot-owner-session', grant_id);
    f.s.request('dot-token', grant_id);
    assert.throws(() => f.s.dispatch('engineering-session', grant_id, blank), /BRIEF_CHANGED/);
    assert.equal(f.count(), 0);
  }
  const visible = 'e\u0301 fix the parser';
  const f = fixture(t, visible);
  const { grant_id } = f.offer({...terms, brief_sha256: H(visible)});
  f.s.accept('dot-owner-session', grant_id);
  f.s.request('dot-token', grant_id);
  assert.equal(f.s.dispatch('engineering-session', grant_id, visible).state, 'dispatched');
  assert.equal(f.count(), 1);
});

test('an exact retained blank brief still replays after restart without creating work', t => {
  for (const blank of ['\u0301\u20dd', '\u2800']) {
    for (const prefixed of [false, true]) {
      const f = fixture(t, blank);
      const { grant_id } = f.offer({ ...terms, brief_sha256: H(blank) });
      f.s.accept('dot-owner-session', grant_id);
      f.s.request('dot-token', grant_id);
      const legacyBrief = prefixed ? `Repository: ${terms.repository}\nCommit: ${terms.commit}\n\n${blank}` : blank;
      const original = f.seedRetained(grant_id, legacyBrief);
      f.reopen();
      assert.deepEqual(f.s.dispatch('engineering-session', grant_id, blank), original);
      assert.equal(f.count(), 1);
      assert.equal(f.creates(), 0);
      assert.throws(() => f.s.dispatch('engineering-session', grant_id, blank + 'changed'), /BRIEF_CHANGED/);
      f.room({ revision: 4 });
      assert.throws(() => f.s.dispatch('engineering-session', grant_id, blank), /ROOM/);
    }
  }
});
