import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, generateKeyPairSync, sign, verify, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { captureWorkflowDefinition, decodeRetainedDefinition } from '../src/backroom-privacy/knowledge-definition-transfer.ts';
import { EncryptedRoomMemory } from '../src/backroom-privacy/encrypted-journal.ts';
import { coordinateKnowledgeFork, verifiedKnowledgeForkPort } from '../src/backroom-privacy/knowledge-fork-coordinator.ts';
import { initialRecipientState, applyRecipientCommand, recipientLocalReuse } from '../src/backroom-privacy/knowledge-recipient-lifecycle.ts';
import { deliverCorrection, mapCorrection, correctionFenceAllows } from '../src/backroom-privacy/knowledge-correction-delivery.ts';

// Require the independently pinned Rings source; never substitute an allow stub.
const epochPath = process.env.SPAWN_KNOWLEDGE_EPOCH_POLICY;
assert.ok(epochPath, 'Set SPAWN_KNOWLEDGE_EPOCH_POLICY to the reviewed Rings experiment file');
const epochBytes=readFileSync(resolve(epochPath));
const epochBlob=createHash('sha1').update(Buffer.from('blob '+epochBytes.length+'\0')).update(epochBytes).digest('hex');
assert.equal(epochBlob,'a90b9f56d3e412e9ba7b0f1c78c086140321bc90','Rings epoch experiment must match reviewed source');
const { checkKnowledgeEpoch, KNOWLEDGE_EPOCH_POLICY_VERSION: epochVersion } = await import(pathToFileURL(resolve(epochPath)).href);
// Test-only canonical codec (the fixture has JSON scalars and ASCII field names).
const canonical = v => v === null || typeof v !== 'object' ? JSON.stringify(v) : Array.isArray(v) ? '['+v.map(canonical).join(',')+']' : '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
const bytes = v => new TextEncoder().encode(canonical(v));
const hash = v => createHash('sha256').update(v).digest('hex');
const same = (a,b) => canonical(a)===canonical(b);
const signed = (key,body)=>({body:structuredClone(body),signature:sign(null,bytes(body),key.privateKey).toString('hex')});
const valid = (key,s) => !!s && verify(null,bytes(s.body),key.publicKey,Buffer.from(s.signature,'hex'));
const denied = {state:'refused',reason:'not_authorized'};
const requireCurrent = ok => {if(!ok)throw Error('FIXTURE_AUTHORITY_DENIED');};
const definition = {version:1,name:'Review outputs',preset_id:null,sources:[],nodes:[{node_id:'generate',kind:'generate_video',prompt:'Show an approved example',role_id:null,recipe_id:null,reference_artifact_id:null,input_mode:'text'}]};
const definitionCodec = {canonical,hash:v=>'sha256:'+hash(v),parseCreatorDefinition:structuredClone,noSecrets:v=>!v.includes('FIXTURE_DONOR_CREDENTIAL')};
const donorScope={owner_id:'donor-owner',project_id:'donor-project',room_id:'donor-room'};
const recipient={ownerId:'recipient-owner',projectId:'recipient-project'};
const secret='FIXTURE_DONOR_CREDENTIAL';
const lesson={rule:'suffix',suffix:'.review',privateFixture:'SELECTED_SYNTHETIC_LESSON'};
const now='100';
const fromDb=(db,k)=>{const r=db.prepare('SELECT body FROM kv WHERE id=?').get(k);return r?JSON.parse(r.body):null;};
const put=(db,k,v)=>db.prepare('INSERT INTO kv VALUES(?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(k,JSON.stringify(v));
const tx=(db,fn)=>{db.exec('BEGIN IMMEDIATE');try{const out=fn();db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}};

async function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'knowledge-composed-encrypted-'));
  const paths={donor:join(dir,'donor.sqlite'),recipient:join(dir,'recipient.sqlite')};
  let a,b;
  function open(){
    a=new DatabaseSync(paths.donor);b=new DatabaseSync(paths.recipient);
    for(const db of [a,b])db.exec('CREATE TABLE IF NOT EXISTS kv(id TEXT PRIMARY KEY,body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY,digest TEXT NOT NULL,ciphertext BLOB NOT NULL); CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,receipt TEXT NOT NULL)');
  }
  open();t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true});});
  const reopen=()=>{a.close();b.close();open();};
  const donorSigner=generateKeyPairSync('ed25519'), recipientSigner=generateKeyPairSync('ed25519'), criticSigner=generateKeyPairSync('ed25519');
  const donorKey=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  const recipientKey=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
  let duringRead=null,duringDecode=null,loseCommit=false,loseCorrection=false,sourceReads=0,taskReads=0,taskDecodes=0;
  const library={record_version:1,room_id:donorScope.room_id,workflow_id:'existing-library-entry',definition_hash:'sha256:'+hash(bytes(definition)),definition,source:{run_id:'donor-run',review_id:'donor-review'},credentials:secret,grant:'donor-grant',balance:123,payer:'donor-payer',runningJob:'donor-job'};
  put(a,'library',library);
  const sourceSelection={room:donorScope,libraryId:library.workflow_id,definitionHash:library.definition_hash};
  const captured=await captureWorkflowDefinition({workflowsForRoom(room){assert.deepEqual(room,donorScope);return {get(id,key){const saved=fromDb(a,'library');requireCurrent(saved.room_id===id&&saved.workflow_id===key);return saved;}};},async assertReleaseCurrent(s){requireCurrent(same(s,sourceSelection));}},definitionCodec,sourceSelection);
  const data=new Map([['knowledge',bytes(lesson)],['workflow',captured.bytes]]);
  const selected=[...data].map(([selectionId,raw])=>({selectionId,sha256:hash(raw),bytes:raw.length}));
  const manifest={schemaVersion:'backrooms.knowledge.release-selection.v1',authority:'context_only',releaseId:'release-1',source:donorScope,recipient,childState:'inactive',issuedAt:'1',expiresAt:'1000',purpose:'derive',selection:selected};
  const wire=canonical(manifest), request={releaseId:manifest.releaseId,manifestSha256:hash(wire)};
  const candidate=hash(bytes(selected)), pins=selected.map(o=>({releaseDigest:request.manifestSha256,revisionDigest:o.sha256})).sort((x,y)=>x.revisionDigest.localeCompare(y.revisionDigest));
  const acceptedRevision=hash('recipient-accepted-revision');
  put(a,'release',signed(donorSigner,manifest));
  const originalGrant={recipient,request,actorId:'recipient-actor',installationId:'recipient-installation',grantId:'fresh-import-grant',grantEpoch:'1',policyEpoch:'1',keyEpoch:'1',state:'current',membership:'active'};
  put(b,'grant',signed(recipientSigner,originalGrant));
  const grant=()=>fromDb(b,'grant');
  function currentGrant(){const g=grant();return valid(recipientSigner,g)&&g.body.state==='current'&&g.body.membership==='active'&&same(g.body.recipient,recipient)&&same(g.body.request,request)?g.body:null;}
  const correctionStatus=()=>fromDb(a,'notice')?'blocked':'current';
  const permitReceipt=(scope,req)=>same(scope,recipient)&&same(req,request)&&!!currentGrant()&&valid(donorSigner,fromDb(a,'release'))&&hash(canonical(fromDb(a,'release').body))===request.manifestSha256;
  const permitImport=(scope,req)=>permitReceipt(scope,req)&&same(currentGrant(),originalGrant)&&correctionStatus()==='current';
  const pinFor=id=>selected.find(o=>o.selectionId===id);
  const memoryScope=(room,o)=>({room,audience:{kind:'shared'},checkpoint:{roomId:hash(room.room_id),uniqueAddress:hash('unique:'+room.room_id),stateCommitment:hash('checkpoint:'+o.sha256),revision:'1'},content_commitment:o.sha256});
  const childScope=()=>({owner_id:recipient.ownerId,project_id:recipient.projectId,room_id:fromDb(b,'reservation').childId});
  const recipientScope=()=>({ ...recipient, childId:childScope().room_id });
  function blobStore(which,hook){const db=()=>which==='donor'?a:b;return {
    async put(id,raw){const digest=hash(raw);assert.equal(id,'private-backrooms/'+digest);db().prepare('INSERT OR IGNORE INTO blobs VALUES(?,?,?)').run(id,digest,raw);return {key:id,version:digest,etag:digest};},
    async get(ref){const row=db().prepare('SELECT digest,ciphertext FROM blobs WHERE id=?').get(ref.key);requireCurrent(row);hook?.();return {bytes:new Uint8Array(row.ciphertext),version:row.digest,etag:row.digest};}
  };}
  const codec={async decodeAndVerify(raw,scope){assert.equal(hash(raw),scope.content_commitment);return new Uint8Array(raw);}};
  const donorMemory=new EncryptedRoomMemory(blobStore('donor',()=>sourceReads++),{async resolve(scope,actor,action,ref){requireCurrent(actor==='donor-owner'&&same(scope.room,donorScope)&&(action==='write'||permitImport(recipient,request))&&(!ref||ref==='donor-key'));return {key_ref:'donor-key',key:donorKey};}},codec,canonical);
  for(const o of selected){const scope=memoryScope(donorScope,o);put(a,'object:'+o.selectionId,await donorMemory.write(donorScope.owner_id,scope,data.get(o.selectionId)));}
  // The donor can change/delete its library; frozen release must still recover exact bytes.
  put(a,'library',{...library,definition:{...definition,name:'Changed parent'}});
  const use=(g,scope,o,operation)=>({version:epochVersion,ownerId:g.recipient.ownerId,projectId:g.recipient.projectId,actorId:g.actorId,installationId:g.installationId,grantId:g.grantId,audienceId:'shared',selectionId:o.selectionId,roomId:scope.checkpoint.roomId,releaseDigest:request.manifestSha256,recordDigest:o.sha256,grantEpoch:g.grantEpoch,policyEpoch:g.policyEpoch,keyEpoch:g.keyEpoch,recordEpoch:'1',purpose:'derive',operation});
  const epochCurrent=(expected,scope,o,action)=>{const g=currentGrant();return !!g&&checkKnowledgeEpoch(expected,{use:use(g,scope,o,action),state:g.state,membership:g.membership,correction:correctionStatus(),expiresAt:manifest.expiresAt,historyReadEpochs:[]},now)==='allow';};
  function recipientMemory(o,authority,action){const scope=memoryScope(childScope(),o),expected=use(authority,scope,o,action);return new EncryptedRoomMemory(blobStore('recipient',()=>{if(action==='read'){taskReads++;const hook=duringRead;duringRead=null;hook?.();}}),{async resolve(s,actor,requested,ref){requireCurrent(same(s,scope)&&actor===expected.actorId&&requested===action&&(!ref||ref==='recipient-key-1')&&epochCurrent(expected,s,o,action));return {key_ref:'recipient-key-1',key:recipientKey};}},{async decodeAndVerify(raw,scope){if(action==='read'){taskDecodes++;const hook=duringDecode;duringDecode=null;hook?.();}return codec.decodeAndVerify(raw,scope);}},canonical);}
  const reservationCurrent=r=>{const retained=fromDb(b,'reservation');return permitImport(r.recipient,request)&&retained&&same(r,retained.reservation);};
  const refFor=o=>fromDb(b,'staged:'+o.selectionId);
  const host={now:()=>now,
    async readOriginal(s,r){if(!permitReceipt(s,r))return denied;const ready=fromDb(b,'fork');if(ready)return ready;if(!permitImport(s,r))return denied;const old=fromDb(b,'reservation');return old?{state:'reserved',reservation:old.reservation}:{state:'absent'};},
    async readManifest(s,r){return permitImport(s,r)?{state:'available',canonical:wire}:{state:'refused'};},
    async authorize(s,r,c){return permitImport(s,r)&&c===wire?{state:'current',fence:'import-epoch-1'}:{state:'refused'};},
    async readObject(s,r,id,fence){if(!permitImport(s,r)||fence!=='import-epoch-1')return {state:'refused'};const o=pinFor(id);return {state:'available',bytes:await donorMemory.read(donorScope.owner_id,memoryScope(donorScope,o),fromDb(a,'object:'+id)),openings:{synthetic:true}};},
    async reserveVerified(s,r,c,fence,objects){requireCurrent(permitImport(s,r)&&c===wire&&fence==='import-epoch-1'&&same(objects,selected));return tx(b,()=>{const old=fromDb(b,'reservation');if(old)return {state:'reserved',reservation:old.reservation};const reservation={operationId:randomUUID(),recipient:s,...r,fence,objects};put(b,'reservation',{reservation,childId:randomUUID()});put(b,'recipient-state',initialRecipientState(candidate,pins));return {state:'reserved',reservation};});},
    async readSelected(r,o){if(!reservationCurrent(r))return {state:'refused'};return {state:'available',bytes:await donorMemory.read(donorScope.owner_id,memoryScope(donorScope,o),fromDb(a,'object:'+o.selectionId))};},
    async stageSelected(r,o,raw){if(!reservationCurrent(r))return 'refused';assert.equal(hash(raw),o.sha256);if(o.selectionId==='workflow')assert.equal(decodeRetainedDefinition(definitionCodec,{selectionId:o.selectionId,kind:'workflow',sha256:o.sha256,sizeBytes:o.bytes,bytes:raw}).kind,'workflow');if(refFor(o))return 'staged';const record=await recipientMemory(o,originalGrant,'write').write(originalGrant.actorId,memoryScope(childScope(),o),raw);if(!reservationCurrent(r))return 'refused';tx(b,()=>put(b,'staged:'+o.selectionId,record));return 'staged';},
    async commitInactive(r){if(!reservationCurrent(r))return denied;const ready=tx(b,()=>{const old=fromDb(b,'fork');if(old)return old;if(recipientLocalReuse(fromDb(b,'recipient-state'))!==acceptedRevision)return {state:'pending',operationId:r.operationId};for(const o of selected){const record=refFor(o);assert.equal(record.scope.content_commitment,o.sha256);const stored=b.prepare('SELECT digest,ciphertext FROM blobs WHERE id=?').get(record.object.key);assert.equal(hash(stored.ciphertext),record.ciphertext_sha256);}const result={state:'ready',operationId:r.operationId,childId:childScope().room_id,active:false};put(b,'child',{childId:result.childId,ownerId:recipient.ownerId,projectId:recipient.projectId,active:false});put(b,'fork',result);return result;});if(ready.state==='ready'&&loseCommit){loseCommit=false;throw Error('lost child commit acknowledgement');}return ready;},
    async refuseInvalid(){return {state:'refused',reason:'invalid_selection'};}
  };
  // This is NOT the actual #40 codec. The separate Rings SDK fixture exercises it.
  const selectionCodec={decodeCanonicalKnowledgeReleaseSelection(c){assert.equal(c,wire);return JSON.parse(c);},async verifyReleasedObjectBytes(m,id,opening,raw){requireCurrent(opening.synthetic===true&&canonical(m)===wire);const pin=pinFor(id);requireCurrent(hash(raw)===pin.sha256&&raw.length===pin.bytes);return {selectionId:id,sha256:pin.sha256,sizeBytes:pin.bytes,bytes:new Uint8Array(raw)};}};
  const fork=()=>coordinateKnowledgeFork(verifiedKnowledgeForkPort(selectionCodec,host),recipient,request);
  const review={kind:'review',id:'critic-review',review:{candidate,predecessor:null,epoch:0,sources:pins,reviewReceipt:hash('critic-review'),verdict:'supports'}};
  const accept={kind:'accept',id:'recipient-accept',candidate,predecessor:null,epoch:0,reviewReceipt:review.review.reviewReceipt,revision:acceptedRevision,acceptanceReceipt:hash('recipient-accept'),authorityReceipt:hash('recipient-authority')};
  const proof=(key,c)=>signed(key,{scope:recipientScope(),command:c});
  async function apply(c,p,inTransaction=false){return applyRecipientCommand({async transact(s,command,key,fingerprint,step){if(!same(s,recipientScope())||!permitReceipt(recipient,request)||!valid(command.kind==='review'?criticSigner:command.kind==='accept'?recipientSigner:donorSigner,p)||!same(p.body,{scope:s,command}))return denied;const run=()=>{const old=b.prepare('SELECT fingerprint,receipt FROM receipts WHERE id=?').get(key);if(old)return old.fingerprint===fingerprint?JSON.parse(old.receipt):{state:'refused',reason:'changed_request'};if(command.kind!=='correction'&&!permitImport(recipient,request))return denied;const transition=step(fromDb(b,'recipient-state'));put(b,'recipient-state',transition.next);b.prepare('INSERT INTO receipts VALUES(?,?,?)').run(key,fingerprint,JSON.stringify(transition.reply));return transition.reply;};return inTransaction?run():tx(b,run);}},recipientScope(),c);}
  const reviewNow=()=>apply(review,proof(criticSigner,review));
  const acceptNow=()=>apply(accept,proof(recipientSigner,accept));
  function admission(taskId='recipient-task-2',input=['new.ts','new.review']) {
    const g=currentGrant();
    requireCurrent(g&&fromDb(b,'child')&&recipientLocalReuse(fromDb(b,'recipient-state'))===acceptedRevision&&correctionStatus()==='current');
    const body={taskId,purpose:'derive',grant:g,revision:acceptedRevision,request,budget:'0',input:structuredClone(input)};
    return tx(b,()=>{const old=fromDb(b,'admission:'+taskId);if(old){requireCurrent(same(old.body,body));return old;}const value=signed(recipientSigner,body);put(b,'admission:'+taskId,value);return value;});
  }
  function assertReuse(admitted,input){
    const g=currentGrant(), state=fromDb(b,'recipient-state');
    const fence={scope:recipientScope(),candidate,epoch:state.epoch,sources:pins.map(p=>p.revisionDigest)};
    requireCurrent(valid(recipientSigner,admitted)&&same(fromDb(b,'admission:'+admitted.body.taskId),admitted)&&same(admitted.body.input,input)&&g&&same(g,admitted.body.grant)&&admitted.body.revision===recipientLocalReuse(state)&&same(admitted.body.request,request)&&correctionFenceAllows(fence,{...fence,state:correctionStatus()}));
  }
  async function reuse(input,admitted){
    assertReuse(admitted,input);
    const prior=fromDb(b,'task-result:'+admitted.body.taskId);if(prior)return prior.output;
    const values={};
    for(const o of selected){const raw=await recipientMemory(o,admitted.body.grant,'read').read(admitted.body.grant.actorId,memoryScope(childScope(),o),refFor(o));values[o.selectionId]=raw;}
    const rule=JSON.parse(new TextDecoder().decode(values.knowledge));
    const imported=decodeRetainedDefinition(definitionCodec,{selectionId:'workflow',kind:'workflow',sha256:pinFor('workflow').sha256,sizeBytes:values.workflow.length,bytes:values.workflow});assert.deepEqual(imported.definition,definition);
    const output=input.filter(file=>file.endsWith(rule.suffix));
    return tx(b,()=>{assertReuse(admitted,input);const old=fromDb(b,'task-result:'+admitted.body.taskId);if(old)return old.output;put(b,'task-result:'+admitted.body.taskId,{taskId:admitted.body.taskId,input,output});return output;});
  }
  async function assertCustodySeparation(){
    for(const o of selected){const donor=fromDb(a,'object:'+o.selectionId),record=refFor(o);assert.notEqual(donor.key_ref,record.key_ref);assert.notEqual(donor.ciphertext_sha256,record.ciphertext_sha256);assert.deepEqual(record.scope.room,childScope());
      const row=b.prepare('SELECT ciphertext FROM blobs WHERE id=?').get(record.object.key);
      const aad=bytes({version:record.version,scope:record.scope,key_ref:record.key_ref});
      await assert.rejects(crypto.subtle.decrypt({name:'AES-GCM',iv:Buffer.from(record.iv_base64,'base64'),additionalData:aad},donorKey,row.ciphertext));
    }
  }
  function changeGrant(change){put(b,'grant',signed(recipientSigner,{...grant().body,...change}));}
  function publishCorrection(){const pin=pins.find(p=>p.revisionDigest===pinFor('knowledge').sha256);const notice={kind:'correction',id:'notice-1',target:pin,noticeReceipt:hash('notice'),authorityReceipt:hash('authority'),correction:'retracted',replacement:null};const raw=bytes({command:notice,proof:proof(donorSigner,notice)});put(a,'notice',{digest:hash(raw),raw:Buffer.from(raw).toString('base64'),state:'queued',fence:0});}
  function delivery(){const owns=c=>{const n=fromDb(a,'notice');return n.state==='leased'&&String(n.fence)===c.fence;};const update=(c,state)=>{if(!owns(c))return false;put(a,'notice',{...fromDb(a,'notice'),state});return true;};return deliverCorrection({async claim(){const n=fromDb(a,'notice');if(!n||n.state!=='queued')return null;put(a,'notice',{...n,state:'leased',fence:n.fence+1});return {fence:String(n.fence+1),packet:{deliveryId:'notice-delivery',recipient:recipientScope(),noticeDigest:n.digest,noticeBytes:new Uint8Array(Buffer.from(n.raw,'base64'))}};},async dispatch(c){requireCurrent(owns(c)&&permitReceipt(recipient,request));const old=fromDb(b,'correction-receipt');if(old)return old.receipt;const n=JSON.parse(new TextDecoder().decode(c.packet.noticeBytes));const leaf=hash('derived-local-recipe');const mapping=mapCorrection([...pins.map(p=>({revision:p.revisionDigest,aliases:[],dependsOn:[]})),{revision:leaf,aliases:[],dependsOn:pins.map(p=>p.revisionDigest)},{revision:hash('second-generation'),aliases:[],dependsOn:[leaf]}],n.command.target.revisionDigest);assert.equal(mapping.state,'resolved');b.exec('BEGIN IMMEDIATE');let receipt;try{assert.deepEqual(await apply(n.command,n.proof,true),{state:'correction_recorded',quarantined:true});put(b,'quarantine',mapping.affected);const body={deliveryId:c.packet.deliveryId,recipient:recipientScope(),noticeDigest:c.packet.noticeDigest,outcome:'recorded'};const auth=signed(recipientSigner,body);receipt={...body,receiptDigest:hash(bytes(auth))};put(b,'correction-receipt',{receipt,auth});b.exec('COMMIT');}catch(e){b.exec('ROLLBACK');throw e;}if(loseCorrection){loseCorrection=false;throw Error('lost correction acknowledgement');}return receipt;},async authenticate(c,r){const stored=fromDb(b,'correction-receipt');return same(stored.receipt,r)&&valid(recipientSigner,stored.auth)&&r.receiptDigest===hash(bytes(stored.auth));},async complete(c){return update(c,'recorded');},async retry(c){return update(c,'queued');},async hold(c){return update(c,'held');}});}
  return {fork,reviewNow,acceptNow,wrongAccept:()=>apply(accept,proof(criticSigner,accept)),admission,reuse,changeGrant,publishCorrection,delivery,reopen,loseCommit:()=>loseCommit=true,loseCorrection:()=>loseCorrection=true,afterRead:fn=>duringRead=fn,afterDecode:fn=>duringDecode=fn,assertCustodySeparation,recipientValue:k=>fromDb(b,k),donorValue:k=>fromDb(a,k),receipt:id=>b.prepare('SELECT receipt FROM receipts WHERE id=?').get(id)?.receipt,recipientBytes:()=>readFileSync(paths.recipient),paths,counts:()=>({sourceReads,taskReads,taskDecodes}),objectCount:()=>b.prepare('SELECT count(*) AS n FROM blobs').get().n};
}

async function acceptedChild(f){const pending=await f.fork();assert.equal(pending.state,'pending');assert.equal(f.recipientValue('child'),null);assert.equal((await f.reviewNow()).state,'reviewed');assert.equal(f.recipientValue('child'),null);assert.equal((await f.wrongAccept()).state,'refused');assert.equal((await f.acceptNow()).state,'accepted');return pending;}

test('joined encrypted release, receiving review, inactive child, fresh admission, correction and revocation preserve originals',async t=>{
  const f=await fixture(t);const pending=await acceptedChild(f);
  assert.equal(f.recipientValue('admission:recipient-task-2'),null);assert.throws(()=>f.admission(),/DENIED/);
  f.loseCommit();assert.deepEqual(await f.fork(),{state:'pending'});f.reopen();const ready=await f.fork();
  assert.equal(ready.state,'ready');assert.equal(ready.operationId,pending.operationId);assert.equal(ready.active,false);assert.deepEqual(await f.fork(),ready);assert.equal(f.objectCount(),2);
  await f.assertCustodySeparation();
  const child=f.recipientValue('child'),accepted=f.receipt('accept:recipient-accept');assert.equal(child.active,false);assert.equal(f.recipientValue('admission:recipient-task-2'),null);
  await assert.rejects(f.reuse(['new.review'],null),/DENIED/);assert.equal(f.recipientValue('task-result:recipient-task-2'),null);
  const input=['new.ts','new.review'],admitted=f.admission(), before=f.counts().sourceReads;
  assert.throws(()=>f.admission('recipient-task-2',['changed.review']),/DENIED/);
  await assert.rejects(f.reuse(['changed.review'],admitted),/DENIED/);
  f.reopen();assert.deepEqual(await f.reuse(input,admitted),['new.review']);assert.equal(f.counts().sourceReads,before);assert.equal(f.recipientValue('child').active,false);
  const originalTask=f.recipientValue('task-result:recipient-task-2'),taskReads=f.counts().taskReads;
  assert.deepEqual(await f.reuse(input,admitted),['new.review']);assert.equal(f.counts().taskReads,taskReads);
  const nextInput=['another.review'],next=f.admission('recipient-task-3',nextInput);
  for(const excluded of [secret,'donor-payer','donor-job','donor-grant','donor-run','SELECTED_SYNTHETIC_LESSON','Show an approved example'])assert.equal(f.recipientBytes().includes(Buffer.from(excluded)),false,excluded);
  f.publishCorrection();const reads=f.counts().taskReads;
  assert.throws(()=>f.admission('recipient-task-4',['unsafe.review']),/DENIED/);
  await assert.rejects(f.reuse(nextInput,next),/DENIED/);assert.equal(f.counts().taskReads,reads);assert.equal(f.recipientValue('quarantine'),null);
  f.loseCorrection();assert.equal(await f.delivery(),'retry');f.reopen();assert.equal(await f.delivery(),'recorded');assert.equal(await f.delivery(),'idle');
  const quarantine=f.recipientValue('quarantine');assert.ok(quarantine.includes(hash('derived-local-recipe')));assert.ok(quarantine.includes(hash('second-generation')));assert.equal(f.receipt('accept:recipient-accept'),accepted);
  assert.deepEqual(await f.fork(),ready);await assert.rejects(f.reuse(nextInput,next),/DENIED/);assert.equal(f.recipientValue('task-result:recipient-task-3'),null);assert.deepEqual(f.recipientValue('task-result:recipient-task-2'),originalTask);
  f.changeGrant({state:'revoked'});assert.deepEqual(await f.fork(),denied);assert.deepEqual(await f.acceptNow(),denied);await assert.rejects(f.reuse(nextInput,next),/DENIED/);assert.deepEqual(f.recipientValue('child'),child);assert.equal(f.receipt('accept:recipient-accept'),accepted);
});

test('same encryption key cannot carry a stale task grant across async retrieval or rejoin',async t=>{
  const f=await fixture(t);await acceptedChild(f);assert.equal((await f.fork()).state,'ready');const input=['new.ts','new.review'],admitted=f.admission();const historical=f.receipt('accept:recipient-accept');
  f.afterRead(()=>f.changeGrant({grantId:'fresh-rejoin',grantEpoch:'2'}));await assert.rejects(f.reuse(input,admitted),/DENIED/);assert.equal(f.counts().taskDecodes,0);assert.equal(f.recipientValue('task-result:recipient-task-2'),null);
  f.changeGrant({state:'revoked'});await assert.rejects(f.reuse(input,admitted),/DENIED/);f.changeGrant({state:'current',grantId:'fresh-rejoin-again',grantEpoch:'3'});await assert.rejects(f.reuse(input,admitted),/DENIED/);assert.throws(()=>f.admission(),/DENIED/);f.reopen();assert.equal(f.receipt('accept:recipient-accept'),historical);assert.equal(f.recipientValue('task-result:recipient-task-2'),null);
});

test('correction before inactive commit preserves the reviewed original without creating a child or admission',async t=>{
  const f=await fixture(t);await acceptedChild(f);const accepted=f.receipt('accept:recipient-accept');f.publishCorrection();assert.deepEqual(await f.fork(),denied);assert.equal(f.recipientValue('child'),null);assert.throws(()=>f.admission(),/DENIED/);assert.equal(await f.delivery(),'recorded');f.reopen();assert.equal(f.receipt('accept:recipient-accept'),accepted);assert.equal(f.recipientValue('child'),null);assert.equal(f.recipientValue('admission:recipient-task-2'),null);
});

test('authoritative correction during encrypted read denies before decoding; no new task result',async t=>{
  const f=await fixture(t);await acceptedChild(f);assert.equal((await f.fork()).state,'ready');const input=['new.ts','new.review'],admitted=f.admission();const historical=f.receipt('accept:recipient-accept');f.afterRead(f.publishCorrection);await assert.rejects(f.reuse(input,admitted),/DENIED/);assert.equal(f.counts().taskDecodes,0);assert.equal(f.recipientValue('task-result:recipient-task-2'),null);assert.equal(f.recipientValue('quarantine'),null);assert.equal(await f.delivery(),'recorded');f.reopen();assert.equal(f.receipt('accept:recipient-accept'),historical);await assert.rejects(f.reuse(input,admitted),/DENIED/);
});

test('policy rotation during decode denies disclosure and task commit even when grant and key stay equal',async t=>{
  const f=await fixture(t);await acceptedChild(f);assert.equal((await f.fork()).state,'ready');const input=['new.ts','new.review'],admitted=f.admission();f.afterDecode(()=>f.changeGrant({policyEpoch:'2'}));await assert.rejects(f.reuse(input,admitted),/DENIED/);assert.equal(f.counts().taskDecodes,1);assert.equal(f.recipientValue('task-result:recipient-task-2'),null);
});
