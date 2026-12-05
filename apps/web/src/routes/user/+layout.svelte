<script lang="ts">
  import { tick } from 'svelte';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { useSession } from '$lib/auth-client';
  import { useI18n } from '$lib/i18n/runtime';
  import { supportCopy } from '$lib/i18n/support';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import {
    SparklesIcon,
    Building06Icon,
    Key01Icon,
    UserCircleIcon,
    Mail01Icon,
    Comment01Icon,
  } from '@hugeicons/core-free-icons';

  interface Props {
    children: import('svelte').Snippet;
    data: { unreadCount: number };
  }

  let { children, data }: Props = $props();

  const session = useSession();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const unreadCount = $derived(data.unreadCount ?? 0);

  // Auth guard - redirect if not authenticated
  $effect(() => {
    if (!$session.isPending && !$session.data?.user) {
      goto($page.url.pathname === '/user/feedback' ? '/support' : '/');
    }
  });

  const navItems = $derived([
    { href: '/user/skills', label: messages.settingsLayout.skills, icon: SparklesIcon },
    { href: '/user/messages', label: messages.settingsLayout.messages, icon: Mail01Icon, badge: true },
    { href: '/user/organizations', label: messages.settingsLayout.organizations, icon: Building06Icon },
    { href: '/user/tokens', label: messages.settingsLayout.apiTokens, icon: Key01Icon },
    { href: '/user/feedback', label: supportCopy[i18n.locale()].tab, icon: Comment01Icon },
    { href: '/user/account', label: messages.settingsLayout.account, icon: UserCircleIcon },
  ]);

  function isActive(href: string): boolean {
    return $page.url.pathname === href || $page.url.pathname.startsWith(href + '/');
  }

  let navEl = $state<HTMLElement>();

  // Scroll active tab into view on mobile
  $effect(() => {
    $page.url.pathname;
    i18n.locale();
    tick().then(() => {
      if (!navEl) return;
      const active = navEl.querySelector('.nav-item-active') as HTMLElement | null;
      if (active) {
        navEl.scrollLeft = active.offsetLeft - navEl.offsetWidth / 2 + active.offsetWidth / 2;
      }
    });
  });
</script>

<svelte:head>
  <title>{messages.settingsLayout.title} - SkillsCat</title>
  <meta name="robots" content="noindex, nofollow, noarchive" />
</svelte:head>

{#if $session.isPending}
  <div class="settings-loading">
    <div class="loading-spinner"></div>
  </div>
{:else if $session.data?.user}
  <div class="settings-layout">
    <aside class="settings-sidebar">
      <h2 class="sidebar-title">{messages.settingsLayout.title}</h2>
      <nav class="sidebar-nav" bind:this={navEl}>
        {#each navItems as item}
          <a
            href={i18n.href(item.href)}
            class="nav-item"
            class:nav-item-active={isActive(item.href)}
            aria-current={isActive(item.href) ? 'page' : undefined}
          >
            <HugeiconsIcon icon={item.icon} size={18} />
            {item.label}
            {#if item.badge && unreadCount > 0}
              <span class="nav-badge">{unreadCount > 99 ? '99+' : unreadCount}</span>
            {/if}
          </a>
        {/each}
      </nav>
    </aside>
    <main class="settings-content">
      {@render children()}
    </main>
  </div>
{/if}

<style>
  .settings-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: calc(100vh - 8rem);
  }

  .loading-spinner {
    width: 2rem;
    height: 2rem;
    border: 3px solid var(--border);
    border-top-color: var(--primary);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .settings-layout {
    max-width: 1200px;
    margin: 0 auto;
    padding: 2rem 1rem;
    display: grid;
    grid-template-columns: 220px 1fr;
    gap: 2rem;
  }

  .settings-sidebar {
    position: sticky;
    top: 6rem;
    height: fit-content;
  }

  .sidebar-title {
    font-size: 1.25rem;
    font-weight: 700;
    margin-bottom: 1rem;
    color: var(--foreground);
  }

  .sidebar-nav {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
  }

  .nav-item {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    font-size: 0.9375rem;
    font-weight: 500;
    color: var(--muted-foreground);
    text-decoration: none;
    border-radius: var(--radius-md);
    transition: all 0.15s ease;
  }

  .nav-item:hover {
    color: var(--foreground);
    background: var(--muted);
  }

  .nav-item-active {
    color: var(--primary);
    background: var(--primary-subtle);
  }

  .nav-item-active:hover {
    color: var(--primary);
    background: var(--primary-subtle);
  }

  .nav-badge {
    margin-left: auto;
    min-width: 20px;
    height: 20px;
    padding: 0 6px;
    font-size: 0.6875rem;
    font-weight: 600;
    line-height: 20px;
    text-align: center;
    color: white;
    background: var(--primary);
    border-radius: 9999px;
  }

  .settings-content {
    min-width: 0;
    overflow-x: hidden;
  }

  @media (max-width: 768px) {
    .settings-layout {
      grid-template-columns: minmax(0, 1fr);
      gap: 1rem;
      padding: 1rem;
    }

    .settings-sidebar {
      position: static;
      overflow: hidden;
    }

    .sidebar-title {
      display: none;
    }

    .sidebar-nav {
      flex-direction: row;
      flex-wrap: nowrap;
      gap: 0.375rem;
      overflow-x: auto;
      -webkit-overflow-scrolling: touch;
      scrollbar-width: none;
      padding-bottom: 2px;
    }

    .sidebar-nav::-webkit-scrollbar {
      display: none;
    }

    .nav-item {
      padding: 0.5rem 0.75rem;
      font-size: 0.8125rem;
      white-space: nowrap;
      flex-shrink: 0;
    }
  }
</style>
