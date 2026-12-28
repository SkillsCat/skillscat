import { afterEach, describe, expect, it, vi } from 'vitest';
import { addSearchHistoryEntry, loadSearchHistory, saveSearchHistory, watchSearchHistory } from '../src/lib/search-history';

afterEach(() => { vi.unstubAllGlobals(); });

function historyWindow() {
  const storage = new Map<string, string>();
  const target = Object.assign(new EventTarget(), {
    localStorage: {
      getItem(key: string) { return storage.get(key) ?? null; },
      setItem(key: string, value: string) { storage.set(key, value); },
      removeItem(key: string) { storage.delete(key); },
    },
  });
  vi.stubGlobal('window', target);
  return { storage, target };
}

describe('search history across inputs', () => {
  it('does not resurrect cleared entries when a different search box submits', () => {
    historyWindow();
    saveSearchHistory(['First', 'Second']);
    let top: string[] = [];
    let page: string[] = [];
    const stopTop = watchSearchHistory(value => { top = value; });
    const stopPage = watchSearchHistory(value => { page = value; });
    expect(top).toEqual(['First', 'Second']);
    saveSearchHistory([]);
    expect(top).toEqual([]);
    saveSearchHistory(addSearchHistoryEntry(top, 'Next'));
    expect(page).toEqual(['Next']);
    expect(loadSearchHistory()).toEqual(['Next']);
    stopTop();
    saveSearchHistory(['Last']);
    expect(top).toEqual(['Next']);
    expect(page).toEqual(['Last']);
    stopPage();
  });

  it('handles changes from other tabs, history restores, malformed data and private storage failures', () => {
    const { storage, target } = historyWindow();
    const receive = vi.fn();
    const stop = watchSearchHistory(receive);
    const key = 'skillscat:search-history:v1';
    storage.set(key, '[" New ",1]');
    target.dispatchEvent(Object.assign(new Event('storage'), { key }));
    expect(receive).toHaveBeenLastCalledWith(['New']);
    storage.clear();
    target.dispatchEvent(Object.assign(new Event('storage'), { key: null }));
    expect(receive).toHaveBeenLastCalledWith([]);
    storage.set(key, '["Other tab"]');
    target.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    expect(receive).toHaveBeenLastCalledWith(['Other tab']);
    storage.set(key, '{malformed');
    expect(loadSearchHistory()).toEqual([]);
    Object.defineProperty(target, 'localStorage', { get() { throw new Error('storage disabled'); } });
    saveSearchHistory(['In memory']);
    expect(receive).toHaveBeenLastCalledWith(['In memory']);
    saveSearchHistory([]);
    expect(receive).toHaveBeenLastCalledWith([]);
    stop();
  });
});
