import type { CreationProgress } from "./creationProgress";
import type { CreationPlan, CreationStep } from "./creationTypes";

/** Inert request contract; the host must authorize and fence each command. */
export interface CreationStepRequest {
  plan: CreationPlan;
  step: CreationStep;
  progress: CreationProgress;
  idempotencyKey: string;
}
