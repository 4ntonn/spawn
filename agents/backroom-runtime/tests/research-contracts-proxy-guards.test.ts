import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NATIVE_RESEARCH_NORMALIZATION, NATIVE_RESEARCH_OWNER, NATIVE_RESEARCH_PROTOCOL,
  nativeResearchConversation,
} from '../src/native-research-contract.ts';
import { canonicalJson, sha256 } from '../src/contracts.ts';
import { parseResearchBinding } from '../src/research-contracts.ts';

async function makeSignedBinding() {
  const selector = { owner_id: 'owner_1', project_id: 'project_1', run_id: 'run_1' };
  const basis = {
    version: 'spawn.native-research-binding.v2' as const,
    selector,
    binding_ref: 'binding_proxy_guard_1',
    owner_hash: await sha256('owner_1'),
    conversation_id: nativeResearchConversation(selector),
    delivery_key: 'delivery_proxy_guard_1',
    protocol: NATIVE_RESEARCH_PROTOCOL,
    runtime_owner: NATIVE_RESEARCH_OWNER,
    normalization_version: NATIVE_RESEARCH_NORMALIZATION,
    transport: 'synthetic_native' as const,
    system_instructions: 'Use only supplied source.',
    message: 'Evaluate source text.',
    date_label: 'Tue, Dec 1, 2026',
    max_output_tokens: 512,
    deadline_ms: Date.now() + 60_000,
  };
  return {
    ...basis,
    binding_hash: await sha256(canonicalJson(basis)),
    wire_sha256: await sha256('wire-proxy-guard'),
  };
}

function revokedProxy(target: object): object {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

// The binding arrives from the native authority over a service binding, the
// same untrusted-object boundary parseBinding guards in contracts.ts: a
// revoked Proxy there fails closed as NATIVE_BINDING_INVALID, never as a raw
// TypeError. parseResearchBinding must keep the same typed-code contract for
// the binding, its nested selector, and its options, so bridge callers and
// the research provider see NATIVE_RESEARCH_BINDING_CHANGED instead of an
// arbitrary trap error escaping the entrypoint.
test('parseResearchBinding fails closed with a typed code on revoked proxies and throwing traps', async () => {
  const valid = await makeSignedBinding();
  assert.equal((await parseResearchBinding(valid)).binding_ref, valid.binding_ref);

  await assert.rejects(parseResearchBinding(revokedProxy({ ...valid })),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);
  await assert.rejects(parseResearchBinding({ ...valid, selector: revokedProxy({ ...valid.selector }) }),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);
  await assert.rejects(
    parseResearchBinding(valid, revokedProxy({ allowLegacyDateLabel: true }) as { allowLegacyDateLabel?: boolean }),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);

  const throwingOwnKeys = new Proxy({ ...valid }, {
    ownKeys() { throw new Error('trap-boom'); },
  });
  await assert.rejects(parseResearchBinding(throwingOwnKeys),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);

  const throwingDescriptor = new Proxy({ ...valid }, {
    getOwnPropertyDescriptor() { throw new Error('trap-boom'); },
  });
  await assert.rejects(parseResearchBinding(throwingDescriptor),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);

  const throwingPrototype = new Proxy({ ...valid }, {
    getPrototypeOf() { throw new Error('trap-boom'); },
  });
  await assert.rejects(parseResearchBinding(throwingPrototype),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);
});

// The catch that normalizes trap failures must not inspect the caught value:
// a trap can throw a Proxy whose getPrototypeOf trap throws (so
// `error instanceof Error` itself throws) or an Error whose message getter
// throws. Either inspection would let an untyped error escape instead of
// NATIVE_RESEARCH_BINDING_CHANGED.
test('parseResearchBinding fails closed when the thrown value cannot be inspected', async () => {
  const valid = await makeSignedBinding();

  const uninspectablePrototype = new Proxy(new Error('trap-boom'), {
    getPrototypeOf() { throw new Error('uninspectable'); },
  });
  const throwingUninspectable = new Proxy({ ...valid }, {
    ownKeys() { throw uninspectablePrototype; },
  });
  await assert.rejects(parseResearchBinding(throwingUninspectable),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);

  const throwingMessage = new Error('trap-boom');
  Object.defineProperty(throwingMessage, 'message', {
    get() { throw new Error('uninspectable'); },
  });
  const throwingMessageTrap = new Proxy({ ...valid }, {
    ownKeys() { throw throwingMessage; },
  });
  await assert.rejects(parseResearchBinding(throwingMessageTrap),
    /^Error: NATIVE_RESEARCH_BINDING_CHANGED$/);
});
