// Preserve the original revert-only API and source type while sharing the
// exact-original envelope, canonical inclusion and fee reader with recovery.
export { observeBaseBullOriginalRevert } from "./bull-base-original-execution";
export type { BaseBullOriginalWalletEntry, BaseBullReceiptSource as BaseBullRevertSource } from "./bull-base-original-execution";
