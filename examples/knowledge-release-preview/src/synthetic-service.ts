import { makeReleasePreviewRequest, readReleaseCatalog, readReleasePreview, releaseSourceKey, type KnowledgeReleasePreviewPort, type ReleaseCatalog, type ReleasePreview, type ReleaseSource } from '../../../protocol/src/features/rooms/knowledgeReleasePreview.ts';

const digest = (char: string) => char.repeat(64);
// Frozen (including the nested workflow): this exported fixture is the
// default source for every service created without one, so a caller
// rewriting it would silently change the source identity -- owner,
// project, room, revision and workflow hash -- that later services and
// list() calls are checked against.
export const fixtureSource: ReleaseSource = Object.freeze({
  ownerId: 'fixture-source-owner', projectId: 'fixture-source-project', roomId: 'fixture-room', roomRevision: 7,
  workflow: Object.freeze({ libraryId: 'fixture-saved-workflow', definitionHash: 'sha256:' + digest('a') }),
});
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
  require(typeof now === 'function');
  source = structuredClone(source);
  const readClock = (): number => {
    const value = now();
    require(Number.isSafeInteger(value) && value >= 0);
    return value;
  };
  const checkSignal = (signal: AbortSignal): void => {
    require(signal !== null && typeof signal === 'object' && typeof signal.throwIfAborted === 'function');
    signal.throwIfAborted();
  };
  let catalog: ReleaseCatalog | null = null, last: ReleasePreview | null = null, serial = 0;
  const state: DemoSnapshot = { phase:'selection', corrected:false, revoked:false, release:null, child:null, admission:null, receipts:[] };
  const current = () => !state.corrected && !state.revoked;
  const log = (action: Action, actor: string) => {
    require(state.release);
    state.receipts.push({sequence: state.receipts.length + 1, action, actor, manifestSha256:state.release.manifestSha256});
  };
  const port: KnowledgeReleasePreviewPort = {
    async list(expected, signal) {
      checkSignal(signal);
      require(
        expected !== null &&
          typeof expected === 'object' &&
          !Array.isArray(expected) &&
          (expected.workflow === undefined ||
            (expected.workflow !== null &&
              typeof expected.workflow === 'object' &&
              !Array.isArray(expected.workflow))),
      );
      require(state.phase === 'selection' && current() && releaseSourceKey(expected) === releaseSourceKey(source));
      const nowMs = readClock();
      const workflow = {selectionId:'workflow-1',kind:'workflow' as const,label:'Evidence review workflow',revision:'7',bindingDigest:digest('b'),dependencies:[],libraryId:source.workflow?.libraryId ?? 'fixture-saved-workflow',definitionHash:source.workflow?.definitionHash ?? 'sha256:'+digest('a')};
      const recipient = {ownerId:'fixture-recipient-owner',projectId:'fixture-recipient-project',label:'Recipient research'};
      catalog = readReleaseCatalog({source,catalogId:'fixture-catalog-'+(++serial),expiresAt:nowMs+120000,offers:[
        {offerId:'knowledge',recipient,mode:'accepted_knowledge',purpose:'derive',items:[workflow,{selectionId:'knowledge-1',kind:'knowledge',label:'Verified extraction rule',revision:'3',bindingDigest:digest('c'),dependencies:['workflow-1']}]},
        {offerId:'template',recipient,mode:'team_workflow',purpose:'evaluate',items:[workflow,{selectionId:'agent-1',kind:'agent_definition',label:'Evidence critic definition',revision:'2',bindingDigest:digest('d'),dependencies:[]}]},
      ]},source,nowMs);
      last = null;
      return structuredClone(catalog);
    },
    async preview(request, signal) {
      checkSignal(signal);
      require(
        state.phase==='selection' &&
          current() &&
          catalog &&
          request !== null &&
          typeof request === 'object' &&
          !Array.isArray(request) &&
          typeof request.offerId === 'string' &&
          Array.isArray(request.selection),
      );
      const selectionIds = request.selection.map(item => {
        require(item !== null && typeof item === 'object' && !Array.isArray(item) && typeof item.selectionId === 'string');
        return item.selectionId;
      });
      const captured = catalog;
      const nowMs = readClock();
      const exact = makeReleasePreviewRequest(captured,request.offerId,selectionIds,nowMs);
      const reply = readReleasePreview({request,manifestSha256:await sha256(exact),expiresAt:Math.min(captured.expiresAt,nowMs+60000),state:'preview_only',childState:'inactive'},exact,nowMs,captured.expiresAt);
      checkSignal(signal); require(current() && state.phase==='selection' && catalog===captured);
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
      const nowMs = readClock();
      require(state.phase==='selection' && preview && last && catalog && last.expiresAt>nowMs);
      const exact = readReleasePreview(preview,last.request,nowMs,catalog.expiresAt);
      require(exact.manifestSha256===last.manifestSha256 && exact.expiresAt===last.expiresAt);
      state.release=structuredClone(last); state.phase='released'; log(action,'fixture-source-owner');
    } else if(action==='review') {
      require(state.phase==='released' && state.release && state.release.expiresAt>readClock());
      state.phase='reviewed'; log(action,'fixture-recipient-critic');
    } else if(action==='accept') {
      require(state.phase==='reviewed' && state.release && state.release.expiresAt>readClock());
      const {ownerId,projectId}=state.release.request.recipient;
      state.child={childId:'fixture-new-child',ownerId,projectId,active:false}; state.phase='inactive'; log(action,'fixture-recipient-owner');
    } else if(action==='admit') {
      require(state.phase==='inactive' && state.release && state.release.expiresAt>readClock());
      state.admission={taskId:'fixture-new-task',authority:'fresh-recipient-fixture'}; state.phase='admitted'; log(action,'fixture-recipient-admission');
    } else if(action==='reuse') {
      require(state.phase==='admitted' && state.release && state.release.expiresAt>readClock()); log(action,'fixture-recipient-admission');
    } else require(false);
  }};
}
