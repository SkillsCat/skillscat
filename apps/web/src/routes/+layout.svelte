<script lang="ts">
  import '../app.css';
  import { browser } from '$app/environment';
  import { beforeNavigate } from '$app/navigation';
  import type { LayoutData } from './$types';
  import { createLazyAuthSession, reportSessionError, resolveSessionUser, setAuthSession } from '$lib/auth-session';
  import { setNotificationStatus } from '$lib/notification-status';
  import Navbar from '$lib/components/layout/Navbar.svelte';
  import Footer from '$lib/components/layout/Footer.svelte';
  import { toasts } from '$lib/components/ui/toast-store';
  import { onMount } from 'svelte';
  import { page } from '$app/stores';
  import { createI18nRuntime, setI18nContext, rememberPathLocale } from '$lib/i18n/runtime';

  interface Props {
    children: import('svelte').Snippet;
    data: LayoutData;
  }

  let { children, data }: Props = $props();
  let selectedLocale = $state<LayoutData['locale'] | null>(null);
  const locale = $derived(selectedLocale ?? data.locale);
  $effect(() => { data.locale; selectedLocale = null; });
  let unloading = false;
  const { session, start: startAuthSession } = createLazyAuthSession(() => unloading);
  setAuthSession(session);
  const currentUser = $derived.by(() => {
    const sessionUser = resolveSessionUser($session, data.currentUser);
    if (!sessionUser) {
      return null;
    }

    return {
      id: sessionUser.id,
      name: sessionUser.name ?? null,
      email: sessionUser.email ?? null,
      image: sessionUser.image ?? null,
    };
  });
  const currentUserId = $derived(currentUser?.id ?? null);
  const pageDefersAuthUi = $derived(
    (($page.data as { deferUserState?: boolean } | undefined)?.deferUserState) === true
  );
  const deferAuthUi = $derived(
    ($page.route.id === '/' || pageDefersAuthUi)
      && $session.isPending
      && !data.currentUser
  );

  const i18n = createI18nRuntime({
    getLocale: () => locale,
    setLocale: (nextLocale) => {
      selectedLocale = nextLocale;
    },
  });
  setI18nContext(i18n);

  let scrollY = $state(0);
  let isScrolled = $derived(scrollY > 20);
  let LavaBackground = $state<typeof import('$lib/components/layout/LavaBackground.svelte').default | null>(null);
  let ToastComponent = $state<typeof import('$lib/components/ui/Toast.svelte').default | null>(null);
  let unreadCount = $state(0);
  // Request bookkeeping is not UI state. Making it reactive causes the effect
  // below to cancel its own fetch as soon as the loading/cache state changes.
  let unreadCountLastFetchedAt = 0;
  let unreadCountFetchUserId: string | null = null;
  const UNREAD_COUNT_REFRESH_INTERVAL_MS = 15_000;
  let readRevision = 0;
  setNotificationStatus({
    get unread() { return unreadCount; },
    markRead(userId, all) {
      if (!userId || currentUserId !== userId) return;
      readRevision++;
      unreadCount = all ? 0 : Math.max(0, unreadCount - 1);
      unreadCountFetchUserId = userId;
      unreadCountLastFetchedAt = all ? Date.now() : 0;
    },
  });

  $effect(() => {
    if (browser) {
      document.documentElement.lang = i18n.htmlLang();
      // A direct public link is also a language choice. Remember it only in
      // the browser; Set-Cookie must never poison shared public HTML caches.
      rememberPathLocale($page.url.pathname, i18n.locale());
    }
  });

  async function loadToastUi(): Promise<void> {
    if (ToastComponent) {
      return;
    }

    try {
      const module = await import('$lib/components/ui/Toast.svelte');
      ToastComponent = module.default;
    } catch (error) {
      console.error('Failed to load toast UI:', error);
    }
  }

  $effect(() => {
    if (!browser || ToastComponent || $toasts.length === 0) {
      return;
    }

    void loadToastUi();
  });

  async function loadUnreadCount(userId: string, signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const revision = readRevision;
    const sameUser = unreadCountFetchUserId === userId;
    if (!sameUser) unreadCount = 0;
    if (sameUser && now - unreadCountLastFetchedAt < UNREAD_COUNT_REFRESH_INTERVAL_MS) {
      return;
    }

    try {
      const response = await fetch('/api/notifications/unread-count', {
        signal,
        headers: { accept: 'application/json' }
      });
      if (signal.aborted || revision !== readRevision) return;

      if (response.status === 401) {
        unreadCount = 0;
        unreadCountFetchUserId = null;
        unreadCountLastFetchedAt = Date.now();
        return;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const payload = await response.json() as { success?: boolean; count?: number };
      if (signal.aborted || revision !== readRevision) return;
      if (!payload.success) {
        throw new Error('Failed to fetch unread count');
      }

      unreadCount = typeof payload.count === 'number' ? payload.count : 0;
      unreadCountFetchUserId = userId;
      unreadCountLastFetchedAt = Date.now();
    } catch (err) {
      if (signal.aborted || revision !== readRevision) return;
      reportSessionError('Failed to load unread notification count:', err, () => signal.aborted || revision !== readRevision);
    }
  }

  // Firefox cancels outstanding reads when leaving the document, before
  // pagehide if the next page is slow. Abort at SvelteKit's navigation hook
  // so a real failure on the current page still reaches reportSessionError.
  let unreadRequest: AbortController | undefined;
  beforeNavigate(({ willUnload, complete }) => {
    if (!willUnload) return;
    unloading = true;
    unreadRequest?.abort();
    // Another navigation hook may cancel the departure.
    void complete.catch(() => { unloading = false; });
  });

  // Refresh unread count asynchronously after navigation/session changes without blocking SSR/data.json.
  $effect(() => {
    $page.url.pathname;
    const userId = currentUserId;
    if (!userId) {
      unreadCount = 0;
      unreadCountFetchUserId = null;
      unreadCountLastFetchedAt = 0;
      return;
    }

    const controller = new AbortController();
    unreadRequest = controller;
    const abort = () => controller.abort();
    window.addEventListener('pagehide', abort, { once: true });
    void loadUnreadCount(userId, controller.signal);
    return () => {
      window.removeEventListener('pagehide', abort);
      unreadRequest = undefined;
      abort();
    };
  });

  onMount(() => {
    // Resolve the auth session only when there is evidence of one (server-side
    // currentUser or a better-auth cookie); anonymous visitors never load the
    // better-auth client bundle.
    const stopAuthSession = startAuthSession(Boolean(data.currentUser));

    // A bfcache restore does not run server authorization. Revalidate before
    // displaying a previously authorized view, even if the user is unchanged.
    let mustReload = false;
    const hideSessionPage = (event: PageTransitionEvent) => {
      const route = $page.route.id ?? '';
      const current = $page.data as { org?: { userRole?: string }; skill?: { visibility?: string } };
      mustReload = event.persisted && (
        route.startsWith('/user/') || route.startsWith('/org/[slug]/settings')
        || route === '/bookmarks' || route === '/registry/auth/login'
        || !!current.org?.userRole || current.skill?.visibility === 'private'
      );
      if (mustReload) document.body.style.visibility = 'hidden';
      if (!event.persisted || mustReload) stopAuthSession();
    };
    const restorePage = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      unloading = false;
      if (mustReload) window.location.reload();
      else rememberPathLocale(window.location.pathname, i18n.locale());
    };
    window.addEventListener('pagehide', hideSessionPage);
    window.addEventListener('pageshow', restorePage);

    const enableLavaBackground = () => {
      void import('$lib/components/layout/LavaBackground.svelte')
        .then((module) => { LavaBackground = module.default; })
        .catch(() => { /* The background is decorative. */ });
    };

    let rafId = 0;
    let lavaBackgroundTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let lavaBackgroundIdleId = 0;
    const handleScroll = () => {
      if (rafId) return;
      rafId = requestAnimationFrame(() => {
        scrollY = window.scrollY;
        rafId = 0;
      });
    };

    window.addEventListener('scroll', handleScroll, { passive: true });
    handleScroll();

    if ('requestIdleCallback' in window) {
      lavaBackgroundIdleId = (
        window as Window & {
          requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
          cancelIdleCallback?: (id: number) => void;
        }
      ).requestIdleCallback(enableLavaBackground, { timeout: 1500 });
    } else {
      lavaBackgroundTimeoutId = setTimeout(enableLavaBackground, 750);
    }

    // 注册 Service Worker (仅生产环境)
    const isDev = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!isDev && 'serviceWorker' in navigator) {
      const registerServiceWorker = () => navigator.serviceWorker
        .register('/sw.js')
        .then((registration) => {
          registration.addEventListener('updatefound', () => {
            const newWorker = registration.installing;
            if (newWorker) {
              newWorker.addEventListener('statechange', () => {
                if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                  console.log('[SW] New version available');
                }
              });
            }
          });
        })
        .catch((error) => {
          console.error('[SW] Registration failed:', error);
        });

      if ('requestIdleCallback' in window) {
        (
          window as Window & {
            requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
          }
        ).requestIdleCallback(registerServiceWorker, { timeout: 2000 });
      } else {
        setTimeout(registerServiceWorker, 1200);
      }
    }

    return () => {
      window.removeEventListener('pagehide', hideSessionPage);
      window.removeEventListener('pageshow', restorePage);
      stopAuthSession();
      window.removeEventListener('scroll', handleScroll);
      if (rafId) {
        cancelAnimationFrame(rafId);
      }
      if (lavaBackgroundTimeoutId !== null) {
        clearTimeout(lavaBackgroundTimeoutId);
      }
      if (lavaBackgroundIdleId && 'cancelIdleCallback' in window) {
        (
          window as Window & {
            cancelIdleCallback?: (id: number) => void;
          }
        ).cancelIdleCallback?.(lavaBackgroundIdleId);
      }
    };
  });
</script>

<svelte:head>
  <link
    rel="preload"
    as="font"
    type="font/woff2"
    href={($page.route.id?.startsWith('/skills/') || $page.route.id === '/category/[slug]') ? '/fonts/poppins-latin-800.woff2' : '/fonts/poppins-latin-700.woff2'}
    crossorigin="anonymous"
  />
</svelte:head>

<div class="app-wrapper">
  <!-- Navbar Background - fades in when scrolled -->
  <div class="navbar-bg" class:navbar-bg-visible={isScrolled}></div>

  <div class="app-content">
    <div class="main-container">
      <!-- Lava Lamp Background Effect -->
      {#if LavaBackground}
        <LavaBackground />
      {/if}

      <div class="main-content">
        <Navbar {unreadCount} {currentUser} authPending={deferAuthUi} />

        <main class="flex-1">
          {#if locale === 'ca' && ['/search', '/trending', '/recent', '/top', '/categories', '/category/[slug]'].includes($page.route.id ?? '')}
            <aside class="translation-note max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 sm:pt-6 text-sm text-fg-muted" aria-label="Llengua del contingut">
              <span class="hidden sm:inline">
                La interfície i les categories predefinides són en català. Les descripcions dels skills i les categories generades conserven el text d’origen. La llengua original no consta al catàleg.
              </span>
              <a href="/ca/catala">
                <span class="hidden sm:inline">Consulta l’abast de la traducció.</span>
                <span class="sm:hidden">Quins textos es mantenen en la llengua original?</span>
              </a>
            </aside>
          {/if}
          {@render children()}
        </main>
      </div>
    </div>

    <Footer />
  </div>

  <!-- Global Toast Container -->
  {#if ToastComponent}
    <ToastComponent />
  {/if}
</div>

<style>
  .translation-note a {
    color: var(--primary-text);
    text-decoration: underline;
    text-underline-offset: 0.2em;
  }

  @media (max-width: 639px) {
    .translation-note a { display: inline-flex; align-items: center; min-height: 2.75rem; }
  }

  .app-wrapper {
    position: relative;
    min-height: 100vh;
    min-height: 100dvh;
    background: var(--background);
    overflow-x: hidden;
  }

  /* Navbar Background - covers full navbar height, fades based on scroll */
  .navbar-bg {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: 6rem;
    background: linear-gradient(
      to bottom,
      var(--background) 0%,
      var(--background) 70%,
      transparent 100%
    );
    pointer-events: none;
    z-index: 45;
    opacity: 0;
    transition: opacity 0.25s ease;
  }

  .navbar-bg-visible {
    opacity: 1;
  }

  /* App Content */
  .app-content {
    position: relative;
    min-height: 100vh;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
  }

  /* Main Container with Cute Shadow */
  .main-container {
    position: relative;
    background: var(--background);
    border-radius: 0 0 2rem 2rem;
    box-shadow: 0 8px 0 0 oklch(88% 0.01 75);
    margin-bottom: 1rem;
    min-height: calc(100vh - 4rem);
    min-height: calc(100dvh - 4rem);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }

  :global(.dark) .main-container {
    box-shadow: 0 8px 0 0 oklch(15% 0.01 75);
  }

  /* Main Content - above lava background and navbar-bg */
  .main-content {
    position: relative;
    z-index: 46;
    display: flex;
    flex-direction: column;
    flex: 1;
  }

  /* Footer Adjustments */
  .app-content :global(footer) {
    margin-top: -1.75rem;
    padding-top: 1.5rem;
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }

</style>
