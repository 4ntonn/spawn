import { extend, type CloudflareAgentLike } from '@flue/runtime/cloudflare';
import { recoverFlueAdmission, type NativeAdmissionLookup } from './admission-recovery.ts';

interface RecoveryAgent extends CloudflareAgentLike {
  onRequest(request: Request): Promise<Response>;
}

/** Service-binding RPC only. The public app still exposes no agent HTTP routes. */
export function nativeAdmissionRecoveryExtension(agent: string) {
  return extend<RecoveryAgent>({
    base: Base => class extends Base {
      private readonly admissionStorage: DurableObjectStorage;
      constructor(ctx: DurableObjectState, env: unknown) {
        super(ctx, env);
        this.admissionStorage = ctx.storage;
      }
      async recoverNativeAdmission(intent: NativeAdmissionLookup) {
        return recoverFlueAdmission(agent, this.admissionStorage.sql, intent, async () => {
          // This Flue 2.3.0 route reads the persisted birth uid without enqueuing.
          const response = await this.onRequest(new Request('https://flue.invalid/__flue/internal/instance-info'));
          if (!response.ok) throw new Error('NATIVE_ADMISSION_RECOVERY_UNAVAILABLE');
          return response.json<{ exists?: boolean; uid?: string }>();
        });
      }
    },
  });
}
