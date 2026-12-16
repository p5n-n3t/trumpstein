import assert from 'node:assert/strict';
import test from 'node:test';
import {
  sourceBackfillState,
  shouldAttemptSourceBackfill,
  shouldMarkSourceSkipped,
  isDryRun,
  isRetryableExaStatus,
  retryWithBackoff,
  formatBackfillReport,
} from './backfill-sources-state.mjs';

const TODAY = '2026-08-20';

const fixtures = [
  ['SQL NULL', undefined, 'missing', true],
  ['JSON null', null, 'missing', true],
  ['legacy []', [], 'legacy-empty', true],
  ['fresh skip', [{ searched: '2026-08-01' }], 'fresh-skip', false],
  ['expired skip', [{ searched: '2026-07-20' }], 'expired-skip', true],
  ['accepted source', [{ url: 'https://www.reuters.com/example', title: 'Verified' }], 'sourced', false],
  ['invalid source url', [{ url: 'www.reuters.com/example', title: 'Malformed' }], 'invalid-source', true],
  ['whitespace source url', [{ url: ' ', title: 'Malformed' }], 'invalid-source', true],
  ['incomplete protocol-only url', [{ url: 'https://', title: 'Malformed' }], 'invalid-source', true],
  ['rejected source marker', [{ searched: TODAY }], 'fresh-skip', false],
  ['malformed searched date', [{ searched: 'not-a-date' }], 'unknown', false],
  ['non-array JSON object', { searched: TODAY }, 'unknown', false],
];

for (const [name, sources, state, eligible] of fixtures) {
  test(`${name} has deterministic retry/skip behavior`, () => {
    assert.equal(sourceBackfillState(sources, TODAY), state);
    assert.equal(shouldAttemptSourceBackfill(sources, TODAY), eligible);
    assert.equal(shouldMarkSourceSkipped(sources, TODAY), eligible);
  });
}

test('dry-run is the safe default and only an explicit false disables it', () => {
  assert.equal(isDryRun(undefined), true);
  assert.equal(isDryRun('true'), true);
  assert.equal(isDryRun('false'), false);
  assert.equal(isDryRun('0'), false);
  assert.equal(isDryRun('unexpected'), true);
});

test('only transient Exa failures are retryable', () => {
  assert.equal(isRetryableExaStatus(408), true);
  assert.equal(isRetryableExaStatus(429), true);
  assert.equal(isRetryableExaStatus(503), true);
  assert.equal(isRetryableExaStatus(404), false);
  assert.equal(isRetryableExaStatus(401), false);
});

test('retryWithBackoff retries transient failures and returns the eventual result', async () => {
  let attempts = 0;
  const waits = [];
  const result = await retryWithBackoff(async () => {
    attempts++;
    if (attempts < 3) throw Object.assign(new Error('temporary'), { retryable: true });
    return 'ok';
  }, { attempts: 3, delayMs: 10, sleep: async (ms) => waits.push(ms) });

  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [10, 20]);
});

test('backfill report distinguishes dry-run actions, skipped rows, failures, and remaining work', () => {
  assert.equal(
    formatBackfillReport({ dryRun: true, updated: 2, skipped: 1, failed: 1, remainingEligible: 7 }),
    'Dry run. Would update: 2, would skip: 1, failed: 1, remaining eligible: 7',
  );
});
