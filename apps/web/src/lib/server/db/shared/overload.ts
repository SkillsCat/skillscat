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
