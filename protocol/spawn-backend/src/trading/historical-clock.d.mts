import type { TrustedResearchRecord } from "./trusted-research-contracts";
export function historicalFactKnownAt(clock: TrustedResearchRecord["clocks"], sealAt: number, at: number): boolean;
export function historicalExecutionKnownAt(record: TrustedResearchRecord, sealAt: number, decisionAt: number, scoreAt: number): boolean;
export function historicalNativeIdentityAgrees(records: readonly TrustedResearchRecord[], selected: TrustedResearchRecord, sealAt: number): boolean;
