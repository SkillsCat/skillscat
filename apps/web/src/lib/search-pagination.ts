const DEFAULT_SIZE = 50;
const THREE_COLUMNS = Math.ceil(DEFAULT_SIZE / 3) * 3;

export function parseSearchPageSize(raw: string | null): number {
  return raw === String(THREE_COLUMNS) ? THREE_COLUMNS : DEFAULT_SIZE;
}

// Existing links must keep the same boundaries across hydration, history and resize.
export function buildSearchPath(query: string, page = 1, pageSize = DEFAULT_SIZE): string {
  const params = new URLSearchParams({ q: query });
  if (pageSize !== DEFAULT_SIZE) params.set('pageSize', String(pageSize));
  if (page > 1) params.set('page', String(page));
  return `/search?${params.toString().replaceAll('+', '%20')}`;
}

// Only a new submission may choose the page size. One and two columns
// already fit 50 results, while a three-column grid needs 51.
export function newSearchPath(query: string): string {
  const wide = typeof window !== 'undefined' && window.matchMedia?.('(min-width: 1024px)').matches;
  return buildSearchPath(query.trim(), 1, wide ? THREE_COLUMNS : DEFAULT_SIZE);
}
