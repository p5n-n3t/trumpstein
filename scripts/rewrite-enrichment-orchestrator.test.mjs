import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createEnrichmentLedger, loadEnrichmentLedger } from './enrichment-ledger.mjs';
import {
  getPublicationGate,
  publishRewriteLedger,
  runRewriteChunk,
} from './rewrite-enrichment-orchestrator.mjs';

async function fixtureLedger(jobId = 'rewrite-job') {
  const dir = await mkdtemp(path.join(tmpdir(), 'trump-rewrite-'));
  const ledger = await createEnrichmentLedger({ dir, jobId, mode: 'test', now: '2026-08-20T00:00:00.000Z' });
  ledger.items.push(
    {
      canonical_id: 'entry:1', entry_number: 1, status: 'pending', phase: 'queued', attempt_count: 0,
      quality_gate_result: { status: 'not_run', errors: [] }, source_verification_state: 'unknown',
      enrichment_state: 'not_started', checkpoint: {},
    },
    {
      canonical_id: 'entry:2', entry_number: 2, status: 'pending', phase: 'queued', attempt_count: 0,
      quality_gate_result: { status: 'not_run', errors: [] }, source_verification_state: 'unknown',
      enrichment_state: 'not_started', checkpoint: {},
    },
  );
  return ledger;
}

const readyGate = () => ({ quality_gate_result: { status: 'ready', errors: [] }, source_verification_state: 'verified' });

test('processes a bounded resumable slice and leaves the next item pending', async () => {
  const ledger = await fixtureLedger();
  const seen = [];
  const result = await runRewriteChunk({
    ledger, limit: 1, now: '2026-08-20T00:01:00.000Z',
    rewrite: async item => { seen.push(item.canonical_id); return { title: `rewrite ${item.canonical_id}` }; },
    qualityGate: async () => readyGate(),
  });
  assert.deepEqual(seen, ['entry:1']);
  assert.equal(result.results[0].status, 'ready');
  assert.equal(ledger.items[0].status, 'completed');
  assert.equal(ledger.items[1].status, 'pending');
});

test('defers high-reasoning work and blocks publication', async () => {
  const ledger = await fixtureLedger('high-reasoning-job');
  const result = await runRewriteChunk({
    ledger, limit: 1, reasoningTier: 'high', now: '2026-08-20T00:01:00.000Z',
    rewrite: async () => { throw new Error('must not run'); },
    qualityGate: async () => readyGate(),
  });
  assert.equal(result.results[0].status, 'deferred_high_reasoning');
  assert.equal(ledger.items[0].enrichment_state, 'deferred_high_reasoning');
  assert.equal(getPublicationGate(ledger, { approved: true }).publishable, false);
});

test('rejects publication without explicit approval or complete ready items', async () => {
  const ledger = await fixtureLedger('approval-job');
  assert.equal(getPublicationGate(ledger).publishable, false);
  await assert.rejects(() => publishRewriteLedger(ledger, { persist: async () => {} }), /publication gate blocked/);

  await runRewriteChunk({
    ledger, limit: 2, now: '2026-08-20T00:01:00.000Z',
    rewrite: async () => ({}), qualityGate: async () => readyGate(),
  });
  assert.equal(getPublicationGate(ledger, { approved: true }).publishable, true);
  ledger.items[0].source_verification_state = 'unknown';
  assert.equal(getPublicationGate(ledger, { approved: true }).publishable, false);
  ledger.items[0].source_verification_state = 'verified';
  let writes = 0;
  const published = await publishRewriteLedger(ledger, { approved: true, persist: async () => { writes += 1; } });
  assert.equal(writes, 2);
  assert.deepEqual(published.published, ['entry:1', 'entry:2']);
  assert.equal(ledger.items.every(item => item.persistence_state === 'published'), true);
  const retry = await publishRewriteLedger(ledger, { approved: true, persist: async () => { writes += 1; } });
  assert.deepEqual(retry.published, []);
  assert.equal(writes, 2);
});

test('records processor failures as retryable and can resume from disk', async () => {
  const ledger = await fixtureLedger('retry-job');
  await runRewriteChunk({
    ledger, limit: 1, retryAt: '2026-08-20T01:00:00.000Z', now: '2026-08-20T00:01:00.000Z',
    rewrite: async () => { throw new Error('provider unavailable'); },
    qualityGate: async () => readyGate(),
  });
  assert.equal(ledger.items[0].status, 'retry_wait');
  assert.match(ledger.items[0].last_error, /provider unavailable/);
  const resumed = await loadEnrichmentLedger({ dir: path.dirname(ledger.dir), jobId: 'retry-job' });
  assert.equal(resumed.items[0].status, 'retry_wait');
  assert.equal(resumed.items[0].next_retry_at, '2026-08-20T01:00:00.000Z');
});
