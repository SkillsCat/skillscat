/** A model may only receive the current public version, including on retries. */
export type ModelInputGuard = () => Promise<void>;

export class ModelInputUnavailable extends Error {}

export function guardModelInput(isCurrent: () => Promise<unknown>): ModelInputGuard {
  return async () => {
    let current: unknown;
    try {
      current = await isCurrent();
    } catch (cause) {
      // A failed authorization lookup must not select a different provider.
      throw new ModelInputUnavailable('Failed to verify the public skill revision', { cause });
    }
    if (!current) throw new ModelInputUnavailable('The skill revision is no longer public');
  };
}
