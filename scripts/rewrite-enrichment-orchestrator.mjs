import {
  claimEnrichmentLedgerItems,
  completeEnrichmentLedgerItem,
  failEnrichmentLedgerItem,
  summarizeEnrichmentLedger,
} from './enrichment-ledger.mjs';

/**
 * Run one resumable rewrite slice against a local enrichment ledger.
 *
 * The rewrite and quality-gate functions are injected so this module stays
 * provider/database agnostic. It never publishes or writes corpus data.
 */
export async function runRewriteChunk({
  ledger,
  rewrite,
  qualityGate,
  limit = 1,
  leaseId = 'rewrite-worker',
  leaseMs,
  now,
  reasoningTier = 'medium',
  retryAt,
} = {}) {
  if (!ledger) throw new Error('ledger required');
  if (typeof rewrite !== 'function') throw new Error('rewrite callback required');
  if (typeof qualityGate !== 'function') throw new Error('quality gate callback required');
  if (!['medium', 'high'].includes(reasoningTier)) throw new Error('invalid reasoning tier');

  const claimOptions = { limit, leaseId };
  if (leaseMs !== undefined) claimOptions.leaseMs = leaseMs;
  if (now !== undefined) claimOptions.now = now;
  const claimed = await claimEnrichmentLedgerItems(ledger, claimOptions);
  const results = [];

  for (const item of claimed) {
    try {
      if (reasoningTier === 'high') {
        await completeEnrichmentLedgerItem(ledger, item.canonical_id, {
          quality_gate_result: {
            status: 'rejected',
            errors: ['deferred: high-reasoning task requires final review'],
          },
          enrichment_state: 'deferred_high_reasoning',
          source_verification_state: 'deferred',
          now,
        });
        results.push({ canonical_id: item.canonical_id, status: 'deferred_high_reasoning' });
        continue;
      }

      const rewriteResult = await rewrite(item);
      if (rewriteResult?.defer === true) {
        await completeEnrichmentLedgerItem(ledger, item.canonical_id, {
          quality_gate_result: {
            status: 'rejected',
            errors: [String(rewriteResult.reason || 'deferred for final review')],
          },
          enrichment_state: 'deferred_high_reasoning',
          source_verification_state: 'deferred',
          now,
        });
        results.push({ canonical_id: item.canonical_id, status: 'deferred_high_reasoning' });
        continue;
      }

      const gate = await qualityGate(rewriteResult, item);
      const qualityGateResult = gate?.quality_gate_result || gate;
      if (!qualityGateResult || !['ready', 'rejected'].includes(qualityGateResult.status)) {
        throw new Error('quality gate must return ready or rejected');
      }
      await completeEnrichmentLedgerItem(ledger, item.canonical_id, {
        quality_gate_result: qualityGateResult,
        source_verification_state: gate?.source_verification_state || 'verified',
        enrichment_state: gate?.enrichment_state || 'normalized',
        checkpoint: gate?.checkpoint,
        model: gate?.model,
        now,
      });
      results.push({ canonical_id: item.canonical_id, status: qualityGateResult.status });
    } catch (error) {
      await failEnrichmentLedgerItem(ledger, item.canonical_id, {
        error,
        nextRetryAt: retryAt,
        now,
      });
      results.push({ canonical_id: item.canonical_id, status: 'retry_wait', error: String(error.message || error) });
    }
  }

  return { claimed: claimed.length, results, checkpoint: summarizeEnrichmentLedger(ledger) };
}

/**
 * Publication is an explicit, final step. A ready ledger is still not
 * publishable until the caller supplies an approval event and a persistence
 * callback. This function does not invoke external services by itself.
 */
export function getPublicationGate(ledger, { approved = false } = {}) {
  const blocking = ledger.items
    .filter(item => item.status !== 'completed'
      || item.quality_gate_result?.status !== 'ready'
      || item.source_verification_state !== 'verified')
    .map(item => ({
      canonical_id: item.canonical_id,
      status: item.status,
      quality_status: item.quality_gate_result?.status || 'not_run',
      errors: item.quality_gate_result?.errors || [],
    }));
  return {
    approved: approved === true,
    publishable: approved === true && blocking.length === 0 && ledger.items.length > 0,
    blocking,
    checkpoint: summarizeEnrichmentLedger(ledger),
  };
}

export async function publishRewriteLedger(ledger, { approved = false, persist } = {}) {
  const gate = getPublicationGate(ledger, { approved });
  if (!gate.publishable) throw new Error(`publication gate blocked: ${JSON.stringify(gate)}`);
  if (typeof persist !== 'function') throw new Error('persist callback required after publication approval');
  const published = [];
  for (const item of ledger.items) {
    if (item.persistence_state === 'published') continue;
    await persist(item);
    await completeEnrichmentLedgerItem(ledger, item.canonical_id, {
      quality_gate_result: item.quality_gate_result,
      source_verification_state: item.source_verification_state,
      enrichment_state: item.enrichment_state,
      persistence_state: 'published',
      checkpoint: { ...item.checkpoint, stage: 'published' },
    });
    published.push(item.canonical_id);
  }
  return { published, checkpoint: summarizeEnrichmentLedger(ledger) };
}
