import React, {useState} from 'react';
import {createRoot} from 'react-dom/client';
import type {ReleasePreview} from '../../../protocol/src/features/rooms/knowledgeReleasePreview';
import {KnowledgeReleasePreview} from './KnowledgeReleasePreview';
import {createSyntheticService,fixtureSource,type Action} from './synthetic-service';
import './style.css';

const phases = ['selection','released','reviewed','inactive','admitted'] as const;
const labels = ['Exact selection','Release recorded','Receiving review','Inactive child','Separate admission'];
const actionLabels: Record<Action,string> = {release:'Record synthetic release',review:'Record critic review',accept:'Accept review and create inactive child',admit:'Record fresh recipient admission',correct:'Record correction',revoke:'Revoke recipient access',reuse:'Test future reuse'};
function Demo(){
  const [service]=useState(()=>createSyntheticService());
  const [state,setState]=useState(()=>service.snapshot());
  const [preview,setPreview]=useState<ReleasePreview|null>(null);
  const [enabled,setEnabled]=useState(true);
  const [message,setMessage]=useState('');
  const blocked=state.corrected||state.revoked;
  const phase=phases.indexOf(state.phase);
  function act(action:Action) {
    try {service.act(action, preview??undefined);setState(service.snapshot());setMessage(actionLabels[action]+': recorded in fixture.');}
    catch {setMessage('Refused: the fixture has no current permission for that action.');}
  }
  return <main>
    <header><p className="kicker">SPAWN / KNOWLEDGE LAB</p><h1>Release & receiving</h1><p>Local synthetic service only. No accounts, grants, jobs, keys, funds, native network calls or live publication.</p></header>
    <div className="layout">
      <section className="panel">
        <h2>Source selection</h2><p className="muted">Fixture library · saved workflow · revision 7</p>
        <label className="check"><input type="checkbox" checked={enabled} onChange={e=>setEnabled(e.target.checked)}/> Fixture session available</label>
        {state.phase==='selection'?<KnowledgeReleasePreview source={fixtureSource} port={service.port} enabled={enabled} onPreviewChange={setPreview}/>:<p className="form-note">Exact source selection frozen in the synthetic release below. Reset the example for another original.</p>}
        <button className="button primary" disabled={!preview||!enabled||blocked||state.phase!=='selection'} onClick={()=>act('release')}>{actionLabels.release}</button>
      </section>
      <section className="panel">
        <h2>Receiving & reuse</h2>
        <ol className="stages">{phases.map((p,i)=><li key={p} className={i<=phase?'complete':''} aria-current={i===phase?'step':undefined}><span>{i+1}</span>{labels[i]}</li>)}</ol>
        {state.release&&<div className="receipt"><b>Frozen release</b><p>{state.release.request.selection.length} selected · {state.release.request.mode}</p><code>{state.release.manifestSha256}</code><p>Recipient: {state.release.request.recipient.projectId}</p></div>}
        <div className="actions">
          <button className="button" disabled={blocked||!enabled||state.phase!=='released'} onClick={()=>act('review')}>{actionLabels.review}</button>
          <button className="button" disabled={blocked||!enabled||state.phase!=='reviewed'} onClick={()=>act('accept')}>{actionLabels.accept}</button>
          <button className="button" disabled={blocked||!enabled||state.phase!=='inactive'} onClick={()=>act('admit')}>{actionLabels.admit}</button>
          <button className="button" disabled={blocked||!enabled||state.phase!=='admitted'} onClick={()=>act('reuse')}>{actionLabels.reuse}</button>
        </div>
        {state.child&&<p className="form-note">New child: {state.child.childId}. Inactive; no donor resident identity. {state.admission?'Synthetic task admission recorded separately; nothing executed.':'No task admission yet.'}</p>}
        <div className="actions">
          <button className="button" disabled={!enabled||phase===0||state.corrected} onClick={()=>act('correct')}>{actionLabels.correct}</button>
          <button className="button" disabled={!enabled||phase===0||state.revoked} onClick={()=>act('revoke')}>{actionLabels.revoke}</button>
        </div>
        {blocked&&<p role="status" className="blocked">Future reuse blocked {state.corrected?'by correction':''}{state.corrected&&state.revoked?' and ':''}{state.revoked?'by revocation':''}. Historical fixture receipts remain.</p>}
        <p aria-live="polite" className="message">{message}</p>
        <h3>Historical fixture receipts</h3>
        {state.receipts.length===0?<p className="muted">None recorded.</p>:<ol className="receipt-list">{state.receipts.map(r=><li key={r.sequence}><b>{r.sequence}. {actionLabels[r.action]}</b><span>{r.actor}</span><code>{r.manifestSha256}</code></li>)}</ol>}
      </section>
    </div>
  </main>;
}
function App(){const [generation,setGeneration]=useState(0);return <><div className="top"><span>Isolated demonstration</span><button className="button ghost" onClick={()=>setGeneration(n=>n+1)}>Reset fixture (discards demo only)</button></div><Demo key={generation}/></>}
createRoot(document.getElementById('root')!).render(<App/>);
