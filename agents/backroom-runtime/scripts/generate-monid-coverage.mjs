/**
 * Generate the Monid room-stage coverage doc (M01, Spawn issue #1122).
 *
 * Maps the public catalogue (backrooms/catalogue/bull-atlas.v1.json) onto the
 * M01 capability model: every ordered stage becomes a stage requirement with
 * an evidence kind, a contributor, required effect classes and a default
 * availability of `unavailable` — a new room truthfully reports unavailable
 * capabilities until a qualified route is enabled for it.
 *
 * Deterministic: same atlas input always produces the same markdown.
 * Run: `node scripts/generate-monid-coverage.mjs` from agents/backroom-runtime.
 */
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptDir, '..', '..', '..');
const atlasPath = join(repoRoot, 'backrooms', 'catalogue', 'bull-atlas.v1.json');
const outputPath = join(repoRoot, 'docs', 'monid-room-stage-coverage.md');

/** Evidence kind -> required Monid effect classes. */
export function effectsForEvidence(evidence) {
  switch (evidence) {
    case 'text':
      return ['read'];
    case 'record':
      return ['read', 'artifact'];
    case 'image':
    case 'video':
      return ['artifact'];
    default:
      // An unknown kind is a typo'd atlas entry, not text evidence:
      // defaulting to ['read'] would understate the stage's required
      // effects in the generated coverage doc.
      throw new Error(`unknown evidence kind: ${evidence}`);
  }
}

export function contributionForStage(stage) {
  if (stage.contributor === 'human') return 'human-supplied';
  if (stage.contributor === 'agent') return 'required';
  // Anything else is a typo'd atlas entry; calling it 'required' would
  // claim an automation obligation nobody authored.
  throw new Error(`unknown contributor: ${stage.contributor}`);
}

export function coverageSummary(atlas) {
  const rooms = atlas.rooms ?? [];
  const stages = rooms.flatMap((room) => (room.stages ?? []).map((stage) => ({ room, stage })));
  const evidence = { text: 0, record: 0, image: 0, video: 0, other: 0 };
  for (const { stage } of stages) {
    if (Object.hasOwn(evidence, stage.evidence)) evidence[stage.evidence] += 1;
    else evidence.other += 1;
  }
  const exchanges = rooms.flatMap((room) => room.exchanges ?? []);
  const knownTargets = new Set([
    ...rooms.map((room) => room.id),
    ...(atlas.native_targets ?? []).map((target) => target.id),
  ]);
  for (const room of rooms) {
    for (const exchange of room.exchanges ?? []) {
      if (exchange.target === room.id) {
        throw new Error(`room ${room.id} exchanges with itself, not a peer`);
      }
      if (!knownTargets.has(exchange.target)) {
        throw new Error(`unknown exchange target: ${exchange.target}`);
      }
    }
  }
  return {
    version: atlas.version ?? 1,
    rooms: rooms.length,
    stages: stages.length,
    evidence,
    nonTextStages: evidence.record + evidence.image + evidence.video,
    exchanges: exchanges.length,
    exchangeTargets: [...new Set(exchanges.map((exchange) => exchange.target))].sort(),
  };
}

export function roomStageRows(room) {
  return (room.stages ?? []).map((stage) => ({
    roomId: room.id,
    stageId: stage.id,
    contributor: stage.contributor,
    evidence: stage.evidence,
    contribution: contributionForStage(stage),
    requiredEffects: effectsForEvidence(stage.evidence),
    availability: 'unavailable',
  }));
}

export function renderCoverageMarkdown(atlas) {
  // Only the sample room's rows are rendered below, so validate every
  // stage's evidence kind and contributor up front: a typo anywhere in
  // the atlas must fail generation, not slip into the summary counts.
  for (const room of atlas.rooms ?? [])
    for (const stage of room.stages ?? []) {
      effectsForEvidence(stage.evidence);
      contributionForStage(stage);
    }
  const summary = coverageSummary(atlas);
  const sample = atlas.rooms.find((room) => room.id === 'FIELDNOTE-26') ?? atlas.rooms[0];
  const rows = roomStageRows(sample);
  const lines = [
    '# Monid room-stage coverage (generated)',
    '',
    '> Generated from `backrooms/catalogue/bull-atlas.v1.json` (version '
    + `${summary.version}) by \`agents/backroom-runtime/scripts/generate-monid-coverage.mjs\`. `
    + 'Do not edit by hand; regenerate instead.',
    '',
    '## Summary',
    '',
    '| Population | Count | Meaning |',
    '| --- | ---: | --- |',
    `| Authored Backroom blueprints | ${summary.rooms} | Definitions, not installed rooms |`,
    `| Ordered workflow stages | ${summary.stages} | All stage requirements must be mapped |`,
    `| Non-text evidence stages | ${summary.nonTextStages} | ${summary.evidence.record} record, ${summary.evidence.image} image and ${summary.evidence.video} video requirements; not proof of automation or human-only work |`,
    `| Directed peer exchanges | ${summary.exchanges} | Source-to-target return obligations, not an undirected pair count |`,
    '',
    '## Sample room-stage coverage row',
    '',
    `Room \`${sample.id}\` — "${sample.input}" — has ${rows.length} ordered stages. `
    + 'Availability is `unavailable` under the default Monid profile: a new room '
    + 'receives the default interface with no active provider credentials or budget, '
    + 'and truthfully reports unavailable capabilities until a qualified route is '
    + 'enabled for it.',
    '',
    '| Room | Stage | Contributor | Evidence | Contribution | Required effects | Availability |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of rows) {
    lines.push(`| ${row.roomId} | ${row.stageId} | ${row.contributor} | ${row.evidence} | ${row.contribution} | ${row.requiredEffects.join(', ')} | ${row.availability} |`);
  }
  lines.push(
    '',
    '## Notes',
    '',
    '- Stage requirements bind to the room definition hash, the workflow/stage revision and the reviewer; a stage with a human contributor is a `human-supplied` contribution, not an automation claim.',
    '- An exchange target is a return obligation to a peer room under the existing child-scope and review contract; credentials, entire private context and unrestricted grants never travel with the contribution.',
    '- A catalog entry, role name or room template alone never makes a route executable: only a qualified route plus an enabled room binding can.',
    '',
  );
  return lines.join('\n');
}

export function loadAtlas(path = atlasPath) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Run only when Node started this file as the main module. import.meta.main (Node >= 24.2)
// is false when another module imports this one. Older Node 24 releases lack it: compare
// real paths, because Node resolves symlinks for import.meta.url but keeps process.argv[1]
// as typed, and skip eval callers.
// Only a true main short-circuits: a preloaded module keeps main === false when Node then
// runs it as the entry point, so false must fall through to the realpath comparison.
function isCliEntry(entryArg) {
  if (import.meta.main === true) return true;
  if (!entryArg || process.execArgv.some((arg) => /^(?:-[ep]+|--eval|--print)(?:=|$)/.test(arg))) return false;
  // A --entry-url entry arrives as a file: URL, not a filesystem path.
  let entryPath = entryArg;
  if (entryPath.startsWith('file:')) {
    try { entryPath = fileURLToPath(entryPath); } catch { return false; }
  }
  const self = fileURLToPath(import.meta.url);
  const entry = resolve(entryPath);
  try {
    return realpathSync(self) === realpathSync(entry);
  } catch {
    return self === entry;
  }
}

if (isCliEntry(process.argv[1])) {
  const atlas = loadAtlas();
  writeFileSync(outputPath, renderCoverageMarkdown(atlas));
  const summary = coverageSummary(atlas);
  console.log(`wrote ${outputPath} (${summary.rooms} rooms, ${summary.stages} stages)`);
}
