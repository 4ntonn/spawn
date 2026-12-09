import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(new URL('./readme-tool-args.test.mjs', import.meta.url)));
const README_PATH = join(ROOT, 'grok-bot', 'README.md');
const CONTRACT_PATH = join(ROOT, '..', 'agents', 'mcp-contract', 'spawn-mcp-tools.v1.json');

const CONTRACT = JSON.parse(readFileSync(CONTRACT_PATH, 'utf8'));
const TOOLS = new Map(
  (CONTRACT.tools ?? []).map((tool) => [tool.name, tool]),
);

function firstRunSteps() {
  const readme = readFileSync(README_PATH, 'utf8');
  const start = readme.indexOf('## First run');
  assert.notEqual(start, -1, 'grok-bot README must have a "## First run" section');
  const rest = readme.slice(start);
  const nextHeading = rest.slice('## First run'.length).search(/\n#{2,3} /);
  const section = nextHeading === -1 ? rest : rest.slice(0, '## First run'.length + nextHeading);
  const steps = [];
  // Split on numbered-step starts; a step ends at the next step or at the
  // first blank line (which separates the last step from trailing prose).
  for (const chunk of section.split(/\n(?=\d+\.\s)/)) {
    const m = chunk.match(/^(\d+)\.\s([\s\S]*)/);
    if (!m) continue;
    const text = m[2].split(/\n\s*\n/)[0].replace(/\s+/g, ' ').trim();
    steps.push({ number: Number(m[1]), text });
  }
  assert.ok(steps.length > 0, 'First run section must contain numbered steps');
  return steps;
}

// The README writes "a new idempotency key" in prose where the contract
// field is `idempotency_key`; treat the prose form as naming the field.
function normalize(text) {
  return text.replace(/idempotency key/g, 'idempotency_key');
}

for (const step of firstRunSteps()) {
  test(`first-run step ${step.number} names every required argument of the tools it calls`, () => {
    const text = normalize(step.text);
    const tools = [...new Set(text.match(/spawn_[a-z_]+/g) ?? [])];
    // Steps without a tool call (setup/consent prose) have nothing to check.
    if (tools.length === 0) return;
    for (const name of tools) {
      const tool = TOOLS.get(name);
      assert.ok(tool, `contract must define ${name}`);
      for (const field of tool.inputSchema?.required ?? []) {
        assert.ok(
          text.includes(field),
          `step ${step.number} calls ${name} but never names required argument \`${field}\``,
        );
      }
    }
  });
}
