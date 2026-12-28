const MAX_UNICODE_CODE_POINT = 0x10ffff;

export interface PrefixRange {
  start: string;
  end: string | null;
}

export function getPrefixRangeEnd(prefix: string): string | null {
  if (!prefix) return null;

  const codePoints = Array.from(prefix, (char) => char.codePointAt(0) ?? 0);
  for (let index = codePoints.length - 1; index >= 0; index -= 1) {
    const codePoint = codePoints[index];
    if (codePoint >= MAX_UNICODE_CODE_POINT) continue;

    const next = [...codePoints.slice(0, index), codePoint === 0xd7ff ? 0xe000 : codePoint + 1];
    return String.fromCodePoint(...next);
  }

  return null;
}

export function buildPrefixRange(prefix: string): PrefixRange {
  return {
    start: prefix,
    end: getPrefixRangeEnd(prefix),
  };
}

// Binary range comparisons already enforce a literal prefix. Adding LIKE here
// breaks valid long/multibyte queries under D1's 50-byte pattern limit.
export function prefixPredicate(column: string, range: PrefixRange): string {
  return range.end ? `${column} >= ? AND ${column} < ?` : `${column} >= ?`;
}

export function prefixBindings(range: PrefixRange): string[] {
  return range.end ? [range.start, range.end] : [range.start];
}
