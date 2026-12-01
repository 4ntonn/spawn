import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { A, B, C, openFixtureWorkbench } from './fixture-host.mjs';

const dir = mkdtempSync(join(tmpdir(), 'spawn-offline-demo-'));
const keep = process.argv.includes('--keep');
const host = openFixtureWorkbench(dir);
try {
  const a = () => host.ws(A).conversation;
  const b = () => host.ws(B).conversation;
  const request = host.msg(A, B, 'demo-original', 'demo', null, 'Check the selected evidence.');
  const original = a().enqueue(request, host.who(A).user);
  const lease = a().claim(host.who(A).service);
  a().assertLease(lease, host.who(A).service);
  // Commit at the recipient, intentionally drop the response at the sender.
  b().receive(lease.packet, host.who(A).service);
  const before = host.worker.snapshot();
  host.reopen();
  const recovered = host.worker.reconcileConversation(A, original.original_id, host.who(A).user);
  const reply = b().enqueue(host.msg(B, A, 'demo-reply', 'demo', original.original_id, 'The original evidence is retained.'), host.who(B).user);
  host.worker.tick();
  const read = a().read(reply.original_id, host.who(A).user);
  const research = host.ws(A).research.transport.append(host.research(A, C, 'demo-research'), host.who(A).user);
  const researchLease = host.ws(A).research.claim(host.who(A).service);
  host.ws(A).research.assertLease(researchLease, host.who(A).service);
  host.ws(C).research.transport.receive(researchLease.packet, host.who(A).service);
  host.reopen();
  const researchRecovered = host.worker.reconcileResearch(A, research.delivery_id, host.who(A).user);
  const researchStatus = host.ws(A).research.transport.status(research.delivery_id, host.who(A).user);
  const uncertain = a().enqueue(host.msg(A, B, 'demo-unresolved', 'second'), host.who(A).user);
  a().claim(host.who(A).service);
  a().cancel(uncertain.original_id, host.who(A).user);
  const absent = host.worker.reconcileConversation(A, uncertain.original_id, host.who(A).user);
  const drained = host.worker.drain();
  console.log(JSON.stringify({profile:'local-synthetic-only',original,unresolvedBeforeRecovery:before.unresolved,recovered,reply:read.text,researchStatus:researchStatus.state,researchAttempts:researchStatus.attempts,researchRecovered,absent,drain:drained,retainedDirectory:keep?dir:null},null,2));
} finally {
  host.close();
  if (!keep) rmSync(dir,{recursive:true,force:true});
}
