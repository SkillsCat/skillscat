const DEFAULT_STORAGE_KEY = 'skillscat:search-history:v1';
const SEARCH_HISTORY_CHANGE = 'skillscat:history-change';
const DEFAULT_MAX_ENTRIES = 6;
const DEFAULT_MAX_ENTRY_LENGTH = 120;

interface SearchHistoryOptions {
  storageKey?: string;
  maxEntries?: number;
  maxEntryLength?: number;
}

function resolveOptions(options: SearchHistoryOptions) {
  return {
    storageKey: options.storageKey || DEFAULT_STORAGE_KEY,
    maxEntries: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
    maxEntryLength: options.maxEntryLength ?? DEFAULT_MAX_ENTRY_LENGTH
  };
}

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;

  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function normalizeEntry(entry: string, maxEntryLength: number): string {
  return entry.trim().replace(/\s+/g, ' ').slice(0, maxEntryLength).toWellFormed();
}

function sanitizeEntries(
  entries: unknown[],
  maxEntries: number,
  maxEntryLength: number
): string[] {
  return entries
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => normalizeEntry(entry, maxEntryLength))
    .filter(Boolean)
    .slice(0, maxEntries);
}

export function loadSearchHistory(options: SearchHistoryOptions = {}): string[] {
  const storage = getStorage();
  if (!storage) return [];

  const { storageKey, maxEntries, maxEntryLength } = resolveOptions(options);

  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return [];

    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return sanitizeEntries(parsed, maxEntries, maxEntryLength);
  } catch {
    return [];
  }
}

// The storage event is only sent to other documents. A search page can
// have two independent search inputs and either one can clear the history.
export function watchSearchHistory(receive: (entries: string[]) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const reload = () => receive(loadSearchHistory());
  const stored = (event: StorageEvent) => {
    if (event.key === null || event.key === DEFAULT_STORAGE_KEY) reload();
  };
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) reload();
  };
  const changed = (event: Event) => receive((event as CustomEvent<string[]>).detail);
  window.addEventListener('storage', stored);
  window.addEventListener('pageshow', restored);
  window.addEventListener(SEARCH_HISTORY_CHANGE, changed);
  reload();
  return () => {
    window.removeEventListener('storage', stored);
    window.removeEventListener('pageshow', restored);
    window.removeEventListener(SEARCH_HISTORY_CHANGE, changed);
  };
}

export function saveSearchHistory(entries: string[], options: SearchHistoryOptions = {}): void {
  const storage = getStorage();
  const { storageKey, maxEntries, maxEntryLength } = resolveOptions(options);
  const sanitized = sanitizeEntries(entries, maxEntries, maxEntryLength);
  try {
    if (sanitized.length === 0) storage?.removeItem(storageKey);
    else storage?.setItem(storageKey, JSON.stringify(sanitized));
  } catch {
    // Same-page controls still stay in sync when storage is unavailable.
  }
  if (typeof window !== 'undefined' && storageKey === DEFAULT_STORAGE_KEY) {
    window.dispatchEvent(new CustomEvent(SEARCH_HISTORY_CHANGE, { detail: sanitized }));
  }
}

export function addSearchHistoryEntry(
  entries: string[],
  query: string,
  options: SearchHistoryOptions = {}
): string[] {
  const { maxEntries, maxEntryLength } = resolveOptions(options);
  const normalized = normalizeEntry(query, maxEntryLength);
  if (!normalized) return entries;

  const deduped = [
    normalized,
    ...entries.filter((entry) => normalizeEntry(entry, maxEntryLength).toLowerCase() !== normalized.toLowerCase())
  ];

  return sanitizeEntries(deduped, maxEntries, maxEntryLength);
}

export function filterSearchHistory(
  entries: string[],
  query: string,
  options: SearchHistoryOptions = {}
): string[] {
  const { maxEntries, maxEntryLength } = resolveOptions(options);
  const sanitized = sanitizeEntries(entries, maxEntries, maxEntryLength);
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return sanitized;

  return sanitized.filter((entry) => entry.toLowerCase().includes(normalizedQuery));
}
