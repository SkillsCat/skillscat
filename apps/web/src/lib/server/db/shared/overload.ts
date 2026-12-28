// D1 may reject queued work when a resource window is exhausted. Keep
// legitimate misses, programming errors and unrelated upstream failures distinct.
export const D1_RETRY_AFTER_SECONDS = 10;

export function isD1Overloaded(error: unknown): boolean {
  for (let i = 0; i < 4 && error instanceof Error; i++) {
    if (/\bD1 (?:DB|Database) is overloaded\b/i.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}

// D1 can exhaust its own read retries during a restart or a disconnect.
// Send retry guidance to the reader without replaying authorization checks,
// falling back to an aggregate scan or changing the Worker write policy.
// https://developers.cloudflare.com/d1/observability/debug-d1/
export function isD1ReadUnavailable(error: unknown): boolean {
  if (isD1Overloaded(error)) return true;
  for (let i = 0; i < 4 && error instanceof Error; i++) {
    const message = error.message.trim().replace(/\.$/, '');
    // A bare connection error can also be from R2, GitHub or a client.
    if (/^D1_ERROR:\s*(?:Network connection lost|Replica disconnected from primary)$/i.test(message)) return true;
    const reason = message.replace(/^D1_ERROR:\s*/i, '');
    if (
      reason === 'D1 DB reset because its code was updated' ||
      reason === 'Internal error while starting up D1 DB storage caused object to be reset' ||
      reason === 'Internal error in D1 DB storage caused object to be reset' ||
      reason === 'Cannot resolve D1 DB due to transient issue on remote node'
    ) return true;
    error = error.cause;
  }
  return false;
}
