import { describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

const mocks = vi.hoisted(() => ({
  useSession: vi.fn(),
  importError: null as TypeError | null,
}));

vi.mock('$lib/auth-client', () => ({
  // Keep one module instance. Replacing a cached dynamic import with doMock
  // between tests can leave the next import using the previous factory.
  get useSession() {
    if (mocks.importError) throw mocks.importError;
    return mocks.useSession;
  },
}));

import { createLazyAuthSession, hasSessionCookieHint, reportSessionError, resolveSessionUser } from '../src/lib/auth-session';

describe('resolveSessionUser', () => {
  const serverUser = { id: 'one' };
  const empty = { isPending: false, data: null, error: null };

  it('retains the authenticated render for pending or interrupted requests', () => {
    expect(resolveSessionUser({ ...empty, isPending: true }, serverUser)).toEqual(serverUser);
    expect(resolveSessionUser({ ...empty, error: new TypeError('Load failed') }, serverUser)).toEqual(serverUser);
    expect(resolveSessionUser({ ...empty, error: { status: 503 } }, null)).toBeNull();
  });

  it('honors logout, revoked sessions and account switches', () => {
    expect(resolveSessionUser(empty, serverUser)).toBeNull();
    const signedIn = { ...empty, data: { user: { id: 'two' } } };
    expect(resolveSessionUser(signedIn, serverUser)?.id).toBe('two');
    for (const status of [401, 403]) {
      expect(resolveSessionUser({ ...signedIn, error: { status } }, serverUser)).toBeNull();
    }
  });
});

describe('reportSessionError', () => {
  it('ignores late cancellations but still reports active network and HTTP failures', () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const controller = new AbortController();
      reportSessionError('leaving', new TypeError('NetworkError'), () => controller.signal.aborted);
      vi.advanceTimersByTime(65);
      controller.abort();
      vi.runAllTimers();
      expect(log).not.toHaveBeenCalled();

      const http = new Error('HTTP 503');
      const network = new TypeError('NetworkError');
      reportSessionError('http', http, () => false);
      expect(log).toHaveBeenCalledWith('http', http);
      reportSessionError('offline', network, () => false);
      vi.runAllTimers();
      expect(log).toHaveBeenCalledWith('offline', network);
      expect(log).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe('hasSessionCookieHint', () => {
  it('matches the server-issued auth hint marker cookie', () => {
    expect(hasSessionCookieHint('sc_auth_hint=1')).toBe(true);
  });

  it('matches the marker cookie when it is not the first entry', () => {
    expect(hasSessionCookieHint('skillscat_locale=en; sc_auth_hint=1')).toBe(true);
  });

  it('does not match HttpOnly better-auth cookies, which document.cookie never exposes', () => {
    expect(hasSessionCookieHint('better-auth.session_token=abc123')).toBe(false);
    expect(hasSessionCookieHint('__Secure-better-auth.session_token=abc123')).toBe(false);
  });

  it('does not match a cleared or falsey marker cookie', () => {
    expect(hasSessionCookieHint('sc_auth_hint=')).toBe(false);
    expect(hasSessionCookieHint('sc_auth_hint=0')).toBe(false);
  });

  it('does not match unrelated cookies', () => {
    expect(hasSessionCookieHint('skillscat_locale=en; theme=dark')).toBe(false);
    expect(hasSessionCookieHint('')).toBe(false);
  });

  it('does not match cookies that merely contain the substring', () => {
    expect(hasSessionCookieHint('other=sc_auth_hint=1')).toBe(false);
    expect(hasSessionCookieHint('sc_auth_hint=10')).toBe(false);
    expect(hasSessionCookieHint('xsc_auth_hint=1')).toBe(false);
  });
});

describe('createLazyAuthSession', () => {
  it('starts in a pending state matching the SSR render', () => {
    const { session } = createLazyAuthSession();
    expect(get(session)).toEqual({ data: null, isPending: true, error: null });
  });

  it('resolves to an anonymous state without loading the auth client', () => {
    const { session, start } = createLazyAuthSession();

    const stop = start(false);

    expect(get(session)).toEqual({ data: null, isPending: false, error: null });
    expect(mocks.useSession).not.toHaveBeenCalled();
    stop();
  });

  it.each([true, false])('retains an interrupted import error when unloading is %s', async unloading => {
    const failure = new TypeError('Importing a module script failed');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    mocks.importError = failure;
    const { session, start } = createLazyAuthSession(() => unloading);
    const stop = start(true);
    try {
      await vi.waitFor(() => expect(get(session).isPending).toBe(false));
      expect(get(session).error).toBe(failure);
      vi.runAllTimers();
      if (unloading) expect(log).not.toHaveBeenCalled();
      else expect(log).toHaveBeenCalledWith('Failed to load auth client:', failure);
    } finally {
      stop();
      vi.useRealTimers();
      log.mockRestore();
      mocks.importError = null;
    }
  });

  it('reports subscription errors even when the page is unloading', async () => {
    const failure = new TypeError('Session unavailable');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.useFakeTimers();
    mocks.useSession.mockImplementationOnce(() => { throw failure; });
    const { session, start } = createLazyAuthSession(() => true);
    const stop = start(true);
    try {
      await vi.waitFor(() => expect(get(session).isPending).toBe(false));
      expect(get(session).error).toBe(failure);
      vi.runAllTimers();
      expect(log).toHaveBeenCalledWith('Failed to load auth client:', failure);
    } finally {
      stop();
      vi.useRealTimers();
      log.mockRestore();
      mocks.useSession.mockReset();
    }
  });

  it('loads the auth client and forwards the real session when hinted', async () => {
    const user = { id: 'user-1', name: 'Ada', email: 'ada@example.com', image: null };
    mocks.useSession.mockReturnValue({
      subscribe(run: (value: unknown) => void) {
        run({ data: { user }, isPending: false, error: null });
        return () => {};
      },
    });

    const { session, start } = createLazyAuthSession();
    const stop = start(true);

    await vi.waitFor(() => {
      expect(mocks.useSession).toHaveBeenCalledTimes(1);
    });
    expect(get(session)).toEqual({ data: { user }, isPending: false, error: null });

    stop();
    mocks.useSession.mockReset();
  });
});
