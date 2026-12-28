import { describe, expect, it } from 'vitest';
import { isD1Overloaded, isD1ReadUnavailable } from '../src/lib/server/db/shared/overload';

describe('D1 availability during reads', () => {
  it.each([
    'D1_ERROR: Network connection lost.',
    'D1_ERROR: Replica disconnected from primary.',
    'D1 DB reset because its code was updated.',
    'D1_ERROR: Internal error while starting up D1 DB storage caused object to be reset.',
    'Internal error in D1 DB storage caused object to be reset.',
    'D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node.',
  ])('recognizes a wrapped failure without changing write handling (%s)', (message) => {
    const error = new Error('operation failed', { cause: new Error(message) });
    expect(isD1ReadUnavailable(error)).toBe(true);
    expect(isD1Overloaded(error)).toBe(false);
  });

  it.each([
    'Network connection lost.',
    'R2 GET failed: Network connection lost.',
    'D1_ERROR: no such column: visibility: SQLITE_ERROR',
    'D1_ERROR: Network connection lost. Unexpected payload',
    'D1_ERROR: database or disk is full: SQLITE_FULL',
    'D1_ERROR: SQL logic error',
    'D1_ERROR: not authorized',
    'Internal error',
  ])('keeps unrelated failures distinct (%s)', (message) => {
    expect(isD1ReadUnavailable(new Error(message))).toBe(false);
  });

  it('bounds malformed exception chains', () => {
    const cause = new Error('unrecognized');
    cause.cause = cause;
    expect(isD1ReadUnavailable(cause)).toBe(false);
    expect(isD1ReadUnavailable(null)).toBe(false);
  });
});
