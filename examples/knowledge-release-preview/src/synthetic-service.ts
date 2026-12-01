import { makeReleasePreviewRequest, readReleaseCatalog, readReleasePreview, releaseSourceKey, type KnowledgeReleasePreviewPort, type ReleaseCatalog, type ReleasePreview, type ReleaseSource } from '../../../protocol/src/features/rooms/knowledgeReleasePreview.ts';

const digest = (char: string) => char.repeat(64);
export const fixtureSource: ReleaseSource = {
  ownerId: 'fixture-source-owner', projectId: 'fixture-source-project', roomId: 'fixture-room', roomRevision: 7,
  workflow: { libraryId: 'fixture-saved-workflow', definitionHash: 'sha256:' + digest('a') },
};
export type Action = 'release' | 'review' | 'accept' | 'admit' | 'correct' | 'revoke' | 'reuse';
export type Phase = 'selection' | 'released' | 'reviewed' | 'inactive' | 'admitted';
type Receipt = { sequence: number; action: Action; actor: string; manifestSha256: string };
export type DemoSnapshot = {
  phase: Phase; corrected: boolean; revoked: boolean; release: ReleasePreview | null;
  child: { childId: string; ownerId: string; projectId: string; active: false } | null;
  admission: { taskId: string; authority: 'fresh-recipient-fixture' } | null;
  receipts: Receipt[];
};
export interface DemoService {
  port: KnowledgeReleasePreviewPort;
  snapshot(): DemoSnapshot;
  act(action: Action, preview?: ReleasePreview): void;
}
function require(condition: unknown): asserts condition { if (!condition) throw new Error('Synthetic operation refused. Reload the fixture or check current rights.'); }
async function sha256(value: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('');
}
/** Deliberately in-memory, synthetic-only. No signing authority, SDK signing
 * bytes, native grant, key, job, budget, external service or persistent registry. */
export function createSyntheticService(source = fixtureSource, now = Date.now): DemoService {
  source = structuredClone(source);
  let catalog: ReleaseCatalog | null = null, last: ReleasePreview | null = null, serial = 0;
  const state: DemoSnapshot = { phase:'selection', corrected:false, revoked:false, release:null, child:null, admission:null, receipts:[] };
  const current = () => !state.corrected && !state.revoked;
  const log = (action: Action, actor: string) => {
    require(state.release);
    state.receipts.push({sequence: state.receipts.length + 1, action, actor, manifestSha256:state.release.manifestSha256});
  };
  const port: KnowledgeReleasePreviewPort = {
    async list(expected, signal) {
      signal.throwIfAborted(); require(state.phase === 'selection' && current() && releaseSourceKey(expected) === releaseSourceKey(source));
      const workflow = {selectionId:'workflow-1',kind:'workflow' as const,label:'Evidence review workflow',revision:'7',bindingDigest:digest('b'),dependencies:[],libraryId:'fixture-saved-workflow',definitionHash:'sha256:'+digest('a')};
      const recipient = {ownerId:'fixture-recipient-owner',projectId:'fixture-recipient-project',label:'Recipient research'};
      catalog = readReleaseCatalog({source,catalogId:'fixture-catalog-'+(++serial),expiresAt:now()+120000,offers:[
        {offerId:'knowledge',recipient,mode:'accepted_knowledge',purpose:'derive',items:[workflow,{selectionId:'knowledge-1',kind:'knowledge',label:'Verified extraction rule',revision:'3',bindingDigest:digest('c'),dependencies:['workflow-1']}]},
        {offerId:'template',recipient,mode:'team_workflow',purpose:'evaluate',items:[workflow,{selectionId:'agent-1',kind:'agent_definition',label:'Evidence critic definition',revision:'2',bindingDigest:digest('d'),dependencies:[]}]},
      ]},source,now());
      last = null;
      return structuredClone(catalog);
    },
    async preview(request, signal) {
      signal.throwIfAborted(); require(state.phase==='selection' && current() && catalog);
      const captured = catalog;
      const exact = makeReleasePreviewRequest(captured,request.offerId,request.selection.map(item=>item.selectionId),now());
      const reply = readReleasePreview({request,manifestSha256:await sha256(exact),expiresAt:Math.min(captured.expiresAt,now()+60000),state:'preview_only',childState:'inactive'},exact,now(),captured.expiresAt);
      signal.throwIfAborted(); require(current() && state.phase==='selection' && catalog===captured);
      last = reply;
      return structuredClone(reply);
    },
  };
  return {port,snapshot:()=>structuredClone(state),act(action,preview) {
    if (action==='correct' || action==='revoke') {
      require(state.phase!=='selection' && !(action==='correct'?state.corrected:state.revoked));
      if(action==='correct') state.corrected=true; else state.revoked=true;
      log(action,'fixture-authority'); return;
    }
    require(current());
    if(action==='release') {
      require(state.phase==='selection' && preview && last && catalog && last.expiresAt>now());
      const exact = readReleasePreview(preview,last.request,now(),catalog.expiresAt);
      require(exact.manifestSha256===last.manifestSha256 && exact.expiresAt===last.expiresAt);
      state.release=structuredClone(last); state.phase='released'; log(action,'fixture-source-owner');
    } else if(action==='review') {
      require(state.phase==='released' && state.release && state.release.expiresAt>now());
      state.phase='reviewed'; log(action,'fixture-recipient-critic');
    } else if(action==='accept') {
      require(state.phase==='reviewed' && state.release && state.release.expiresAt>now());
      const {ownerId,projectId}=state.release.request.recipient;
      state.child={childId:'fixture-new-child',ownerId,projectId,active:false}; state.phase='inactive'; log(action,'fixture-recipient-owner');
    } else if(action==='admit') {
      require(state.phase==='inactive' && state.release && state.release.expiresAt>now());
      state.admission={taskId:'fixture-new-task',authority:'fresh-recipient-fixture'}; state.phase='admitted'; log(action,'fixture-recipient-admission');
    } else if(action==='reuse') {
      require(state.phase==='admitted' && state.release && state.release.expiresAt>now()); log(action,'fixture-recipient-admission');
    } else require(false);
  }};
}
