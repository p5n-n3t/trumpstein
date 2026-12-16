export const RETRY_DAYS = 30;

function hasValidHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    return /^https?:$/.test(parsed.protocol) && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

function hasUrlValue(source) {
  return source?.url !== undefined && source?.url !== null && String(source.url) !== '';
}

function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Mirrors the SQL eligibility predicates in backfill-sources-auto.mjs.
 * JSONB is returned as JavaScript values by Neon; undefined represents SQL NULL.
 */
export function sourceBackfillState(sources, today = new Date().toISOString().slice(0, 10)) {
  if (sources == null) return 'missing';
  if (!Array.isArray(sources)) return 'unknown';
  if (sources.some((source) => hasValidHttpUrl(source?.url))) return 'sourced';
  if (sources.some(hasUrlValue)) return 'invalid-source';
  if (sources.length === 0) return 'legacy-empty';

  const searched = sources.length === 1 && typeof sources[0]?.searched === 'string'
    ? dateOnly(sources[0].searched)
    : null;
  if (!searched) return 'unknown';

  const cutoff = dateOnly(today);
  if (!cutoff) throw new Error('today must be YYYY-MM-DD');
  cutoff.setUTCDate(cutoff.getUTCDate() - RETRY_DAYS);
  return searched < cutoff ? 'expired-skip' : 'fresh-skip';
}

export function shouldAttemptSourceBackfill(sources, today) {
  return ['missing', 'legacy-empty', 'expired-skip', 'invalid-source'].includes(sourceBackfillState(sources, today));
}

export function shouldMarkSourceSkipped(sources, today) {
  return shouldAttemptSourceBackfill(sources, today);
}

export function isDryRun(value) {
  return !['false', '0', 'no', 'off'].includes(String(value ?? '').trim().toLowerCase());
}

export function isRetryableExaStatus(status) {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

export async function retryWithBackoff(operation, {
  attempts = 3,
  delayMs = 250,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!error?.retryable || attempt === attempts - 1) throw error;
      await sleep(delayMs * (2 ** attempt));
    }
  }
  throw new Error('retry attempts must be positive');
}

export function formatBackfillReport({ dryRun, updated, skipped, failed, remainingEligible }) {
  const prefix = dryRun ? 'Dry run. Would update' : 'Done. Updated';
  const skipLabel = dryRun ? 'would skip' : 'skipped';
  return `${prefix}: ${updated}, ${skipLabel}: ${skipped}, failed: ${failed}, remaining eligible: ${remainingEligible}`;
}
