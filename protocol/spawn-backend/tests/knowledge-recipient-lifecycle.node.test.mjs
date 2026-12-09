import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { initialRecipientState, applyRecipientCommand, recipientLocalReuse } from '../src/backroom-privacy/knowledge-recipient-lifecycle.ts';

const hash = value => createHash('sha256').update(value).digest('hex');
const pin = (release, revision) => ({ releaseDigest: hash(release), revisionDigest: hash(revision) });
const source = pin('release-a','source-r1'), replacement = pin('release-b','source-r2');
const a = { ownerId:'recipient-a', projectId:'project-a', childId:'child-a' };
const b = { ownerId:'recipient-b', projectId:'project-b', childId:'child-b' };
const candidate = hash('imported-candidate'), revision = hash('local-r1');
const scopeKey = s => JSON.stringify([s.ownerId,s.projectId,s.childId]);
const review = (overrides={}) => ({ kind:'review', id:'review-1', review:{ candidate, predecessor:null, epoch:0, sources:[source], reviewReceipt:hash('critic-1'), verdict:'supports', ...overrides } });
const accept = (overrides={}) => ({ kind:'accept', id:'accept-1', candidate, predecessor:null, epoch:0, reviewReceipt:hash('critic-1'), revision, acceptanceReceipt:hash('accept-1'), authorityReceipt:hash('authority-1'), ...overrides });
const correction = (overrides={}) => ({ kind:'correction', id:'notice-1', target:source, noticeReceipt:hash('notice-1'), authorityReceipt:hash('donor-authority'), correction:'retracted', replacement:null, ...overrides });

/** SQLite is a reference fixture, not the production port. Simulated trusted
 * authority deliberately refuses revoked actors, invalid receipt sets and unapproved source refs. */
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'recipient-test-')), path=join(dir,'fixture.db');
  let db;
  const rights = new Set([scopeKey(a),scopeKey(b)]), allowed = new Set([JSON.stringify(source)]);
  let dropAck = false, rejectAcceptance = false;
  const open = () => {
    db = new DatabaseSync(path);
    db.exec('CREATE TABLE IF NOT EXISTS states(scope TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS originals(scope TEXT, op TEXT, digest TEXT NOT NULL, command TEXT NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(scope,op));');
  };
  open();
  t.after(()=> {db.close();rmSync(dir,{recursive:true,force:true});});
  const read = s => JSON.parse(db.prepare('SELECT body FROM states WHERE scope=?').get(scopeKey(s)).body);
  function init(s, pins=[source], selectedCandidate=candidate) {db.prepare('INSERT INTO states VALUES(?,?)').run(scopeKey(s),JSON.stringify(initialRecipientState(selectedCandidate,pins)));}
  const port = { async transact(s,command,key,fingerprint,step) {
    const scope = scopeKey(s), digest=hash(fingerprint);
    db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      if (!rights.has(scope) || command.kind==='accept' && rejectAcceptance || command.kind==='review' && command.review.sources.some(p=>!allowed.has(JSON.stringify(p)))) {
        result={state:'refused',reason:'not_authorized'};
      } else {
        const old=db.prepare('SELECT digest,receipt FROM originals WHERE scope=? AND op=?').get(scope,key);
        if (old) result=old.digest===digest?JSON.parse(old.receipt):{state:'refused',reason:'changed_request'};
        else {
          const current=read(s), {next,reply}=step(current);result=reply;
          db.prepare('UPDATE states SET body=? WHERE scope=?').run(JSON.stringify(next),scope);
          db.prepare('INSERT INTO originals VALUES(?,?,?,?,?)').run(scope,key,digest,JSON.stringify(command),JSON.stringify(reply));
        }
      }
      db.exec('COMMIT');
    } catch(e) { db.exec('ROLLBACK'); throw e; }
    if(dropAck){dropAck=false;throw Error('lost acknowledgement after commit');}
    return result;
  }};
  return { init, read, rights, allowed, call:(s,c)=>applyRecipientCommand(port,s,c), restart:()=>{db.close();open();}, lose:()=>{dropAck=true;}, denyAcceptance:()=>{rejectAcceptance=true;}, history:s=>db.prepare('SELECT op,command,receipt FROM originals WHERE scope=? ORDER BY rowid').all(scopeKey(s)).map(r=>({...r})) };
}
async function accepted(f,s=a){f.init(s);assert.equal((await f.call(s,review())).state,'reviewed');assert.equal(recipientLocalReuse(f.read(s)),null);assert.equal((await f.call(s,accept())).state,'accepted');assert.equal(recipientLocalReuse(f.read(s)),revision);}

test('critic review never commits; separate native acceptance is required',async t=>{const f=fixture(t);f.init(a);assert.equal((await f.call(a,review())).state,'reviewed');assert.equal(recipientLocalReuse(f.read(a)),null);assert.equal((await f.call(a,accept({acceptanceReceipt:hash('critic-1')}))).state,'refused');f.denyAcceptance();assert.deepEqual(await f.call(a,accept()),{state:'refused',reason:'not_authorized'});assert.equal(recipientLocalReuse(f.read(a)),null);});
test('a receipt reused across roles is refused; each role needs its own receipt',async t=>{const f=fixture(t);f.init(a);await f.call(a,review());
  // The acceptance receipt replayed as the authority receipt.
  assert.deepEqual(await f.call(a,accept({id:'accept-reuse-1',acceptanceReceipt:hash('authority-1')})),{state:'refused',reason:'invalid'});
  // The review receipt replayed as the authority receipt.
  assert.deepEqual(await f.call(a,accept({id:'accept-reuse-2',authorityReceipt:hash('critic-1')})),{state:'refused',reason:'invalid'});
  // Distinct receipts still accept, and the refusals left no state behind.
  assert.equal((await f.call(a,accept())).state,'accepted');assert.equal(recipientLocalReuse(f.read(a)),revision);
  // The donor notice receipt replayed as the authority receipt.
  assert.deepEqual(await f.call(a,correction({id:'notice-reuse',noticeReceipt:hash('donor-authority')})),{state:'refused',reason:'invalid'});
  assert.equal(recipientLocalReuse(f.read(a)),revision);
  assert.deepEqual(await f.call(a,correction()),{state:'correction_recorded',quarantined:true});});
test('exact original acceptance recovers after lost acknowledgement and database reopen',async t=>{const f=fixture(t);f.init(a);await f.call(a,review());f.lose();await assert.rejects(f.call(a,accept()),/lost acknowledgement/);f.restart();assert.deepEqual(await f.call(a,accept()),{state:'accepted',revision});assert.equal(f.history(a).length,2);assert.deepEqual(await f.call(a,accept({revision:hash('substitution')})),{state:'refused',reason:'changed_request'});});
test('wrong candidate, review, epoch or predecessor refuses without advancing accepted state',async t=>{const f=fixture(t);f.init(a);await f.call(a,review());for(const [i,p] of [{candidate:hash('different')},{reviewReceipt:hash('wrong')},{epoch:1},{predecessor:hash('unrelated')}].entries()){assert.equal((await f.call(a,accept({id:`bad-${i}`,...p}))).state,'refused');}assert.equal(recipientLocalReuse(f.read(a)),null);assert.equal((await f.call(a,accept())).state,'accepted');});
test('consumes a local predecessor once; another prepared candidate cannot overwrite it',async t=>{const f=fixture(t);await accepted(f);const r=review({candidate:hash('new'),predecessor:revision,reviewReceipt:hash('critic-2')});r.id='review-2';await f.call(a,r);const cmd=accept({id:'accept-2',candidate:r.review.candidate,predecessor:revision,reviewReceipt:r.review.reviewReceipt,revision:hash('r2')});assert.equal((await f.call(a,cmd)).state,'accepted');assert.equal((await f.call(a,{...cmd,id:'competing',revision:hash('r3')})).state,'refused');});
test('correction quarantines current knowledge durably; historic acceptance remains unchanged',async t=>{const f=fixture(t);await accepted(f);const original=f.history(a)[1];f.lose();await assert.rejects(f.call(a,correction()),/lost acknowledgement/);f.restart();assert.deepEqual(await f.call(a,correction()),{state:'correction_recorded',quarantined:true});assert.equal(recipientLocalReuse(f.read(a)),null);assert.deepEqual(f.history(a)[1],original);assert.deepEqual(await f.call(a,accept()),{state:'accepted',revision});assert.equal(recipientLocalReuse(f.read(a)),null);assert.equal(f.history(a).length,3);});
test('a correction fences an already reviewed candidate before acceptance',async t=>{const f=fixture(t);f.init(a);await f.call(a,review());await f.call(a,correction());assert.equal((await f.call(a,accept())).state,'refused');assert.equal(f.read(a).pending,null);assert.equal(f.read(a).epoch,1);});
test('corrected source cannot be reused and replacement notice is not permission',async t=>{const f=fixture(t);await accepted(f);await f.call(a,correction({correction:'superseded',replacement}));const r=review({candidate:hash('new'),predecessor:revision,epoch:1,reviewReceipt:hash('critic-2')});r.id='review-2';assert.deepEqual(await f.call(a,r),{state:'refused',reason:'quarantined'});r.id='review-3';r.review.sources=[replacement];assert.deepEqual(await f.call(a,r),{state:'refused',reason:'not_authorized'});f.allowed.add(JSON.stringify(replacement));r.id='review-4';assert.equal((await f.call(a,r)).state,'reviewed');assert.equal(recipientLocalReuse(f.read(a)),null);const cmd=accept({id:'accept-2',candidate:r.review.candidate,predecessor:revision,epoch:1,reviewReceipt:r.review.reviewReceipt,revision:hash('r2'),acceptanceReceipt:hash('accept-2')});assert.equal((await f.call(a,cmd)).state,'accepted');assert.equal(recipientLocalReuse(f.read(a)),hash('r2'));});
test('unrelated and changed notices do not mutate lineage; revoked recipient cannot read original',async t=>{const f=fixture(t);await accepted(f);assert.deepEqual(await f.call(a,correction({target:replacement})),{state:'refused',reason:'unrelated'});assert.equal(recipientLocalReuse(f.read(a)),revision);assert.deepEqual(await f.call(a,correction()),{state:'refused',reason:'changed_request'});f.rights.delete(scopeKey(a));assert.deepEqual(await f.call(a,accept()),{state:'refused',reason:'not_authorized'});assert.deepEqual(await f.call({...a,ownerId:'other'},accept()),{state:'refused',reason:'not_authorized'});});
test('recipient-local mapped correction reaches two descendants without exposing other recipient',async t=>{const f=fixture(t);await accepted(f,a);await accepted(f,b);const notice=correction();const first=await f.call(a,notice);assert.deepEqual(first,{state:'correction_recorded',quarantined:true});assert.equal(recipientLocalReuse(f.read(b)),revision);const second=await f.call(b,notice);assert.deepEqual(second,first);f.restart();assert.equal(recipientLocalReuse(f.read(a)),null);assert.equal(recipientLocalReuse(f.read(b)),null);assert.ok(!JSON.stringify(first).includes(b.childId));assert.ok(!JSON.stringify(second).includes(a.childId));});
test('exact synthetic procedure bytes reused on a different task, then correction blocks retrieval',async t=>{
  const f=fixture(t), bytes=Buffer.from(JSON.stringify({rule:'suffix',suffix:'.secret'})), content=hash(bytes);
  const selected=pin('procedure-release',content);
  f.allowed.add(JSON.stringify(selected));f.init(a,[selected],content);
  const reviewed=review({candidate:content,sources:[selected]});
  await f.call(a,reviewed);await f.call(a,accept({candidate:content}));
  const check=(input,files)=>{assert.equal(hash(input),content);const rule=JSON.parse(input);assert.equal(rule.rule,'suffix');return files.filter(file=>file.endsWith(rule.suffix));};
  assert.deepEqual(check(bytes,['a.ts','donor.secret']),['donor.secret']);
  const use=files=>{const state=f.read(a);assert.equal(recipientLocalReuse(state),revision);assert.equal(state.accepted.candidate,hash(bytes));return check(bytes,files);};
  assert.deepEqual(use(['worker.ts','test.ts','recipient.secret']),['recipient.secret']);
  await f.call(a,correction({target:selected}));f.restart();
  assert.throws(()=>use(['recipient.secret']));assert.equal(recipientLocalReuse(f.read(a)),null);
});
test('an opposed or uncertain critic review cannot be accepted or reused',async t=>{for(const verdict of ['opposes','uncertain']){const f=fixture(t);f.init(a);assert.equal((await f.call(a,review({verdict}))).state,'reviewed');assert.deepEqual(await f.call(a,accept()),{state:'refused',reason:'invalid'});assert.equal(recipientLocalReuse(f.read(a)),null);}});
