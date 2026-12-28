<script lang="ts">
  import type { LayoutData } from './$types';
  import { page } from '$app/stores';
  import { goto } from '$app/navigation';
  import { useSession } from '$lib/auth-client';
  import { resolveSessionUser } from '$lib/auth-session';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import SettingsNavigation from '$lib/components/settings/SettingsNavigation.svelte';
  import {
    SparklesIcon,
    UserMultiple02Icon,
    Key01Icon,
    Settings02Icon,
  } from '@hugeicons/core-free-icons';

  interface Props {
    children: import('svelte').Snippet;
    data: LayoutData;
  }

  let { children, data }: Props = $props();

  const session = useSession();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());

  const org = $derived(data.settingsOrg);
  const slug = $derived($page.params.slug);

  const sameUser = $derived(!!data.currentUser &&
    resolveSessionUser($session, data.currentUser)?.id === data.currentUser.id);
  $effect(() => {
    if (!$session.isPending && !sameUser) {
      goto('/');
    }
  });

  const navItems = $derived([
    { href: `/org/${slug}/settings/skills`, label: messages.orgSettings.skills, icon: SparklesIcon },
    { href: `/org/${slug}/settings/members`, label: messages.orgSettings.members, icon: UserMultiple02Icon },
    { href: `/org/${slug}/settings/tokens`, label: messages.orgSettings.apiTokens, icon: Key01Icon },
    { href: `/org/${slug}/settings`, label: messages.orgSettings.profile, icon: Settings02Icon, exact: true },
  ]);

</script>

<svelte:head>
  <title>{org.visibility === 'private' ? messages.orgSettings.title : `${org.displayName || slug} ${messages.orgSettings.title}`} - SkillsCat</title>
  <meta name="robots" content="noindex, nofollow, noarchive" />
</svelte:head>

{#if sameUser}
  <div class="settings-layout">
    <aside class="settings-sidebar">
      <!-- Org Header -->
      <a href={i18n.href(`/org/${slug}`)} class="org-header">
        <Avatar
          src={org.avatarUrl}
          alt={org.displayName || org.name}
          fallback={org.displayName || org.slug}
          size="sm"
        />
        <div class="org-info">
          <span class="org-name">{org.displayName || org.name}</span>
          <span class="org-slug">@{org.slug}</span>
        </div>
      </a>

      <h2 class="sidebar-title">{messages.orgSettings.title}</h2>
      <SettingsNavigation items={navItems} label={messages.orgSettings.title} organization />
    </aside>
    <div class="settings-content">
      {#key slug}{@render children()}{/key}
    </div>
  </div>
{/if}

<style>
  .settings-layout {
    max-width: 1200px;
    margin: 0 auto;
    padding: 2rem 1rem;
    display: grid;
    /* Leave room for the full team handle while keeping the content aligned. */
    grid-template-columns: 14.5rem minmax(0, 1fr);
    gap: 2rem 1.25rem;
  }

  .settings-sidebar {
    position: sticky;
    top: 6rem;
    height: fit-content;
  }

  .org-header {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.75rem 0.625rem;
    margin-bottom: 1.5rem;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    text-decoration: none;
    color: inherit;
    transition: all 0.15s ease;
  }

  .org-header:hover {
    border-color: var(--primary);
  }

  .org-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .org-name {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--foreground);
    overflow-wrap: anywhere;
  }

  .org-slug {
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .sidebar-title {
    font-size: 0.75rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted-foreground);
    margin-bottom: 0.75rem;
    padding-left: 0.5rem;
  }

  .settings-content {
    min-width: 0;
  }

  .settings-content :global(.btn), .settings-content :global(.copy-button) {
    min-height: 2.75rem;
    min-width: 2.75rem;
    max-width: 100%;
    white-space: normal;
  }

  .settings-content :global(.btn-content) {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .settings-content :global(.btn-danger) {
    background: oklch(50% 0.18 25);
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

    .org-header {
      padding: 0.5rem 0.625rem;
      margin-bottom: 0.5rem;
    }

    .sidebar-title {
      display: none;
    }

  }
</style>
