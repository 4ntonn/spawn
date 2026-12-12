export type MonidEvidenceKind = 'text' | 'record' | 'image' | 'video';
export type MonidCoverageStage = { id: string; contributor: string; evidence: string };
export type MonidCoverageRoom = {
  id: string;
  input: string;
  stages?: MonidCoverageStage[];
  exchanges?: Array<{ target: string; request: string }>;
};
export type MonidCoverageAtlas = { version?: number; rooms: MonidCoverageRoom[] };
export type MonidCoverageRow = {
  roomId: string;
  stageId: string;
  contributor: string;
  evidence: string;
  contribution: string;
  requiredEffects: string[];
  availability: string;
};
export type MonidCoverageSummary = {
  version: number;
  rooms: number;
  stages: number;
  evidence: { text: number; record: number; image: number; video: number; other: number };
  nonTextStages: number;
  exchanges: number;
  exchangeTargets: string[];
};
export function effectsForEvidence(evidence: string): string[];
export function contributionForStage(stage: MonidCoverageStage): string;
export function coverageSummary(atlas: MonidCoverageAtlas): MonidCoverageSummary;
export function roomStageRows(room: MonidCoverageRoom): MonidCoverageRow[];
export function renderCoverageMarkdown(atlas: MonidCoverageAtlas): string;
export function loadAtlas(path?: string): MonidCoverageAtlas;
