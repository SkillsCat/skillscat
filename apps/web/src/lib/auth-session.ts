import { createContext } from 'svelte';
import { writable, type Readable } from 'svelte/store';

/**
 * Lazy auth session store for the root layout.
 *
 * Statically importing `useSession` from '$lib/auth-client' pulls the whole
 * better-auth client into the main entry chunk, which anonymous visitors
 * (the majority of public traffic) pay to download, parse and execute even
 * though they have no session. This module keeps the layout auth-free:
 *
 * - The store starts in `{ isPending: true }` so SSR output and client
 *   hydration render identically (falling back to server-provided user data).
 * - `start()` (called from `onMount`) only dynamically imports the real auth
 *   client when there is evidence of a session (session cookie present, or
 *   the server already injected `currentUser` into layout data).
 * - Without any session hint the store resolves to an anonymous state and
 *   better-auth is never loaded.
 */

export interface SessionUserSnapshot {
  id: string;
  name?: string | null;
  email?: string | null;
  image?: string | null;
}

export interface AuthSessionState {
  data: { user: SessionUserSnapshot } | null;
  isPending: boolean;
  error: unknown;
}

// A navigation can cancel Better Auth's initial fetch (especially in WebKit).
// Only a confirmed client result can supersede the server-authenticated render.
// All reads and writes still authorize the caller independently on the server.
export function resolveSessionUser(session: AuthSessionState, serverUser: SessionUserSnapshot | null) {
  const status = session.error && typeof session.error === 'object' && 'status' in session.error
    ? session.error.status : undefined;
  if (status === 401 || status === 403) return null;
  if (session.data?.user) return session.data.user;
  if (session.isPending || session.error) return serverUser;
  return null;
}

const PENDING_STATE: AuthSessionState = { data: null, isPending: true, error: null };
const ANONYMOUS_STATE: AuthSessionState = { data: null, isPending: false, error: null };

// better-auth cookies are all HttpOnly, so document.cookie cannot see them.
// The server mirrors their presence into a JS-readable marker cookie
// (see withAuthHintCookie in hooks.server.ts), which is what we test here.
const SESSION_COOKIE_PATTERN = /(?:^|;\s*)sc_auth_hint=1(?:;|$)/;

export function hasSessionCookieHint(cookieHeader: string): boolean {
  return SESSION_COOKIE_PATTERN.test(cookieHeader);
}

// Share the root's lazy session. Public organization pages can guard member
// overlays without adding the Better Auth client to the anonymous bundle.
export const [getAuthSession, setAuthSession] = createContext<Readable<AuthSessionState>>();

export interface LazyAuthSession {
  session: Readable<AuthSessionState>;
  /**
   * Resolve the session. Pass `hasSessionHint = true` when the server already
   * knows a user is signed in (e.g. layout data carries `currentUser`).
   * Returns a teardown function.
   */
  start: (hasSessionHint?: boolean) => () => void;
}

// Firefox and WebKit can reject fetch with a TypeError before pagehide, even
// across multiple animation frames. Allow the navigation to cancel the read.
// Only the diagnostic is deferred. Session state and HTTP errors are immediate.
export function reportSessionError(message: string, error: unknown, cancelled: () => boolean) {
  const report = () => {
    if (!cancelled()) console.error(message, error);
  };
  if (error instanceof TypeError) setTimeout(report, 250);
  else report();
}

export function createLazyAuthSession(isUnloading: () => boolean = () => false): LazyAuthSession {
  const store = writable<AuthSessionState>(PENDING_STATE);

  const start = (hasSessionHint = false): (() => void) => {
    const cookieHint =
      typeof document !== 'undefined' && hasSessionCookieHint(document.cookie);

    if (!hasSessionHint && !cookieHint) {
      store.set(ANONYMOUS_STATE);
      return () => {};
    }

    let unsubscribe: (() => void) | undefined;
    let cancelled = false;
    let moduleLoaded = false;

    void import('$lib/auth-client')
      .then(({ useSession }) => {
        if (cancelled) return;
        moduleLoaded = true;
        unsubscribe = useSession().subscribe((value) => {
          store.set({
            data: value.data,
            isPending: value.isPending,
            error: value.error,
          });
        });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Leaving the document can interrupt the import before pagehide.
        // Keep real subscription failures and active-page failures visible.
        const interrupted = !moduleLoaded && error instanceof TypeError && isUnloading();
        reportSessionError('Failed to load auth client:', error, () => cancelled || (interrupted && isUnloading()));
        store.set({ data: null, isPending: false, error });
      });

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  };

  return { session: store, start };
}
