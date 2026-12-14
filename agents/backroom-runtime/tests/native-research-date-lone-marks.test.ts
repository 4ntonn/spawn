import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeResearchSystem } from '../src/native-research-contract.ts';

test('nativeResearchSystem rejects a date of only lone combining marks', () => {
  for (const date of ['\u0301', '\u20d0', '\u0301\u20d0']) {
    assert.throws(
      () => nativeResearchSystem('Sealed instructions', date),
      /NATIVE_RESEARCH_SYSTEM_INVALID/,
    );
  }
  assert.ok(
    nativeResearchSystem('Sealed instructions', 'Thu, Nov 12, 2026')
      .endsWith('Date: Thu, Nov 12, 2026'),
  );
  assert.ok(
    nativeResearchSystem('Sealed instructions', 'Cafe\u0301, Nov 12, 2026')
      .endsWith('Date: Cafe\u0301, Nov 12, 2026'),
  );
});
