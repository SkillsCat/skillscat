<script lang="ts">
  import type { LayoutData } from './$types';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { useSession } from '$lib/auth-client';
  import { resolveSessionUser } from '$lib/auth-session';
  import { useI18n } from '$lib/i18n/runtime';
  import { supportCopy } from '$lib/i18n/support';
  import { getNotificationStatus } from '$lib/notification-status';
  import SettingsNavigation from '$lib/components/settings/SettingsNavigation.svelte';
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
    data: LayoutData;
  }

  let { children, data }: Props = $props();

  const session = useSession();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const notificationStatus = getNotificationStatus();

  const sameUser = $derived(!!data.currentUser &&
    resolveSessionUser($session, data.currentUser)?.id === data.currentUser.id);
  $effect(() => {
    if (!$session.isPending && !sameUser) {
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

</script>

<svelte:head>
  <title>{messages.settingsLayout.title} - SkillsCat</title>
  <meta name="robots" content="noindex, nofollow, noarchive" />
</svelte:head>

{#if sameUser}
  <div class="settings-layout">
    <aside class="settings-sidebar">
      <h2 class="sidebar-title">{messages.settingsLayout.title}</h2>
      <SettingsNavigation items={navItems} label={messages.settingsLayout.title} unread={notificationStatus.unread} />
    </aside>
    <div class="settings-content">
      {@render children()}
    </div>
  </div>
{/if}

<style>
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
      min-width: 0;
    }

    .sidebar-title {
      display: none;
    }

  }
</style>
