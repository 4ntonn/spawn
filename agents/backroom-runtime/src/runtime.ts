import type { NativeAdmissionNamespace } from './admission-recovery.ts';
import { privateAgentProvider } from './private-agent-provider.ts';
import type { PrivateAgentAuthority } from './private-agent-contract.ts';
import { env } from 'cloudflare:workers';
import { instrument, setProvider } from '@flue/runtime';
import type { NativeAuthority } from './contracts.ts';
import { nativeExecutionInstrumentation } from './execution-context.ts';
import { nativeFundedProvider } from './provider.ts';
import { nativeResearchProvider } from './research-provider.ts';
import type { NativeResearchAuthority } from './native-research-contract.ts';

export interface RuntimeEnv {
  NATIVE_WORK: NativeAuthority;
  FLUE_SPAWN_BACKROOM_V1_AGENT?: NativeAdmissionNamespace;
  FLUE_SPAWN_NATIVE_RESEARCH_V2_AGENT?: NativeAdmissionNamespace;
  NATIVE_RESEARCH?: NativeResearchAuthority;
  PRIVATE_AGENTS?: PrivateAgentAuthority;
}

export function nativeAuthority(): NativeAuthority {
  const binding = (env as unknown as RuntimeEnv).NATIVE_WORK;
  if (!binding) throw new Error('NATIVE_AUTHORITY_UNAVAILABLE');
  return binding;
}

instrument(nativeExecutionInstrumentation());
setProvider(nativeFundedProvider(nativeAuthority));
setProvider(nativeResearchProvider(() => {
  const binding = (env as unknown as RuntimeEnv).NATIVE_RESEARCH;
  if (!binding) throw new Error('NATIVE_RESEARCH_AUTHORITY_UNAVAILABLE');
  return binding;
}));

setProvider(privateAgentProvider(() => {
  const binding = (env as unknown as RuntimeEnv).PRIVATE_AGENTS;
  if (!binding) throw new Error('PRIVATE_ROOM_RUNTIME_AUTHORITY_UNAVAILABLE');
  return binding;
}));
