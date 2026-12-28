<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { PageData } from './$types';
  import { invalidateAll } from "$app/navigation";
  import { getNotificationStatus } from '$lib/notification-status';
  import Button from '$lib/components/ui/Button.svelte';
  import ErrorState from '$lib/components/feedback/ErrorState.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import { formatRelativeTimestamp } from '$lib/i18n/relative';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import {
    Building04Icon,
    SparklesIcon,
    MailOpen01Icon,
    MailMinus01Icon,
    CheckListIcon,
  } from "@hugeicons/core-free-icons";

  type Notification = PageData['notifications'][number];

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  const status = getNotificationStatus();
  const serverNotifications = $derived(data.notifications);
  // Confirmed writes already identify the affected rows. Refreshing the entire
  // route here races the next navigation and can restore stale actions. The
  // next server load replaces this overlay. Conflicts still require a reload.
  let localNotifications = $state<Notification[] | null>(null);
  const notifications = $derived(localNotifications ?? serverNotifications);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let ready = $state(false);
  let inboxHeading: HTMLHeadingElement;
  onMount(() => { ready = true; });
  let processing = $state<Record<string, 'accept' | 'reject'>>({});
  let invitationErrors = $state<Record<string, string>>({});
  let joined = $state<Record<string, string>>({});
  let declined = $state<Record<string, boolean>>({});
  let readError = $state(false);
  let markingAllRead = $state(false);
  let autoMarkedRead = $state(false);
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));

  const visibleUnread = $derived(notifications.some((n) => !n.read));
  // The inbox only renders its latest page. Older unread items still count.
  const hasUnread = $derived(visibleUnread || status.unread > 0);

  $effect(() => {
    serverNotifications;
    localNotifications = null;
    loading = false;
    autoMarkedRead = false;
  });

  $effect(() => {
    if (loading || !visibleUnread || autoMarkedRead) return;

    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') void markAllAsRead();
    }, 1500);

    return () => clearTimeout(timer);
  });

  async function loadNotifications() {
    loading = true;
    error = null;
    try {
      const res = await fetch("/api/notifications");
      if (res.ok) {
        const data = (await res.json()) as { notifications: Notification[] };
        localNotifications = data.notifications;
      } else {
        error = copy.messages.failedToLoad;
      }
    } catch {
      error = copy.messages.failedToLoad;
    } finally {
      loading = false;
    }
  }

  async function markAllAsRead() {
    if (markingAllRead || !hasUnread) return;
    const userId = data.currentUser?.id ?? '';
    readError = false;
    markingAllRead = true;
    autoMarkedRead = true;
    try {
      const res = await fetch('/api/notifications/read-all', {
        method: 'POST',
        signal: AbortSignal.timeout(20_000),
      });
      if (res.ok) {
        status.markRead(userId, true);
        localNotifications = notifications.map((n) => ({ ...n, read: true }));
      } else readError = true;
    } catch {
      readError = true;
    } finally {
      markingAllRead = false;
    }
  }

  async function respond(notification: Notification, action: 'accept' | 'reject', button: HTMLElement) {
    const { id, metadata } = notification;
    if (!metadata || !('orgSlug' in metadata) || processing[id]) return;
    const userId = data.currentUser?.id ?? '';
    const card = button.closest('.notification-card');
    const hadFocus = document.activeElement === button;
    processing[id] = action;
    delete invitationErrors[id];
    try {
      const res = await fetch(`/api/notifications/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        if ([400, 404, 409, 410].includes(res.status)) {
          invitationErrors[id] = copy.messages.noLongerPending;
          await invalidateAll();
          // Revocation marks the invitation read in another session. Only
          // update the badge after the refreshed inbox confirms the change.
          const latest = data.notifications.find(item => item.id === id);
          if (!notification.read && (latest?.read || (!latest && res.status === 404))) {
            status.markRead(userId, false);
          }
        } else {
          invitationErrors[id] = copy.messages.responseFailed;
        }
        return;
      }
      if (!notification.read) status.markRead(userId, false);
      if (action === 'accept') joined[id] = metadata.orgSlug;
      else declined[id] = true;
      localNotifications = notifications.map(n => n.id === id ? { ...n, read: true, processed: true } : n);
    } catch {
      invitationErrors[id] = copy.messages.responseFailed;
    } finally {
      delete processing[id];
      await tick();
      // Disabled or removed buttons drop keyboard focus onto the document.
      // Preserve the user's position if they have already moved elsewhere.
      if (hadFocus && (document.activeElement === document.body || document.activeElement === button)) {
        const result = card?.querySelector<HTMLElement>('.joined-link')
          ?? card?.querySelector<HTMLElement>('.notification-status, .notification-error');
        const target = button.isConnected ? button : result?.isConnected ? result : inboxHeading;
        target?.focus();
      }
    }
  }

  function formatRelativeTime(timestamp: number): string {
    return formatRelativeTimestamp(i18n, messages, timestamp);
  }

  function getNotificationIcon(type: string) {
    switch (type) {
      case "org_invite":
        return Building04Icon;
      case "skill_shared":
        return SparklesIcon;
      default:
        return MailOpen01Icon;
    }
  }
</script>

<svelte:head>
  <title>{copy.messages.title} - {messages.settingsLayout.title} - SkillsCat</title>
</svelte:head>

<div class="messages-page">
  <div class="page-header">
    <div class="page-header-row">
      <div>
        <h1 bind:this={inboxHeading} tabindex="-1">{copy.messages.title}</h1>
        <p class="description">{copy.messages.description}</p>
      </div>
      {#if notifications.length}
        <Button
          variant={hasUnread ? "cute-secondary" : "ghost"}
          size="sm"
          onclick={markAllAsRead}
          disabled={!hasUnread || markingAllRead}
        >
          <HugeiconsIcon icon={CheckListIcon} size={16} />
          <span class="read-label" data-action={copy.messages.markAllAsRead}>
            <span>{markingAllRead ? copy.messages.markingAllAsRead : hasUnread ? copy.messages.markAllAsRead : copy.messages.allRead}</span>
          </span>
        </Button>
      {/if}
    </div>
    {#if readError && hasUnread}<p role="alert" class="notification-error">{copy.messages.readFailed}</p>{/if}
  </div>

  <section aria-label={copy.messages.sectionTitle}>
    {#if loading}
      <div class="loading-state">
        <div class="loading-spinner"></div>
        <p>{copy.messages.loading}</p>
      </div>
    {:else if error}
      <ErrorState
        title={copy.messages.failedToLoad}
        message={error}
        primaryActionText={messages.common.tryAgain}
        primaryActionClick={loadNotifications}
      />
    {:else if notifications.length === 0}
      <div class="empty-state">
        <div class="empty-icon">
          <HugeiconsIcon icon={MailMinus01Icon} size={48} />
        </div>
        <h2>{copy.messages.noMessages}</h2>
        <p>{copy.messages.noMessagesDescription}</p>
      </div>
    {:else}
      <div class="notifications-list">
        {#each notifications as notification (notification.id)}
          {@const meta = notification.metadata}
          {@const invite = notification.type === 'org_invite' && meta && typeof meta === 'object' && 'orgSlug' in meta ? meta : null}
          {@const share = notification.type === 'skill_shared' && meta && typeof meta === 'object' && 'skillName' in meta ? meta : null}
          {@const actionable = invite && !notification.processed && !joined[notification.id] && !declined[notification.id]}
          {@const titleId = `notification-${notification.id}`}
          <article
            aria-labelledby={titleId}
            class="notification-card"
            class:notification-unread={!notification.read}
            class:notification-processed={notification.processed}
          >
            <div class="notification-row">
              <div class="notification-icon">
                <HugeiconsIcon icon={getNotificationIcon(notification.type)} size={24} />
              </div>
              <div class="notification-content">
                <div class="notification-header">
                  <h2 class="notification-title" id={titleId}>{invite?.orgName || share?.skillName || notification.title}</h2>
                  <span class="notification-time"
                    >{formatRelativeTime(notification.createdAt)}</span
                  >
                </div>
                {#if invite}
                  <p class="notification-message">{i18n.t(copy.messages.invitedBy, { name: invite.inviterName })}</p>
                  {#if actionable}
                    <p class="audience" id={`${titleId}-audience`}>
                      {#if invite.orgVisibility}
                        <strong>{invite.orgVisibility === 'private' ? copy.organizations.privateOrganization : copy.organizations.publicOrganization}</strong>
                      {/if}
                      {invite.orgVisibility === 'private' ? copy.messages.privateRoster
                        : invite.orgVisibility === 'public' ? copy.messages.publicRoster : copy.messages.legacyRoster}
                    </p>
                  {/if}
                {:else if share}
                  {@const known = share.sharerName && share.sharerName !== 'Someone'}
                  <p class="notification-message">
                    {i18n.t(known ? copy.messages.sharedBy : copy.messages.sharedSkill, {
                      name: share.sharerName,
                      permission: share.permission === 'write' ? copy.skillManage.permissionWrite : copy.skillManage.permissionRead,
                    })}
                  </p>
                  {#if share.privateSkill}
                    <a class="joined-link" href={i18n.href('/user/skills?view=private')}>
                      {copy.messages.openPrivateLibrary}
                    </a>
                  {/if}
                {:else if notification.message}
                  <p class="notification-message">{notification.message}</p>
                {/if}
                {#if joined[notification.id]}
                  <p class="notification-status" role="status">{copy.messages.joined}</p>
                  <a class="joined-link" href={i18n.href(`/org/${encodeURIComponent(joined[notification.id])}`)}>
                    {copy.organizations.viewOrganization}
                  </a>
                {:else if declined[notification.id]}
                  <p class="notification-status" role="status" tabindex="-1">{copy.messages.declined}</p>
                {:else if notification.type === "org_invite" && notification.processed && !invitationErrors[notification.id]}
                  <p class="notification-status">
                    {notification.metadata ? copy.messages.invitationProcessed : copy.messages.processed}
                  </p>
                {/if}
                {#if invitationErrors[notification.id]}
                  <p class="notification-error" role="alert" tabindex="-1">{invitationErrors[notification.id]}</p>
                {/if}
              </div>
            </div>
            {#if actionable}
              <div class="notification-actions">
                <Button
                  variant="cute"
                  size="sm"
                  aria-describedby={`${titleId} ${titleId}-audience`}
                  onclick={(event) => respond(notification, 'accept', event.currentTarget)}
                  disabled={!ready || !!processing[notification.id]}
                >
                  {processing[notification.id] === 'accept'
                    ? copy.messages.accepting
                    : copy.messages.accept}
                </Button>
                <Button
                  variant="cute-secondary"
                  size="sm"
                  aria-describedby={`${titleId} ${titleId}-audience`}
                  onclick={(event) => respond(notification, 'reject', event.currentTarget)}
                  disabled={!ready || !!processing[notification.id]}
                >
                  {processing[notification.id] === 'reject' ? copy.messages.declining : copy.messages.decline}
                </Button>
              </div>
            {/if}
          </article>
        {/each}
      </div>
    {/if}
  </section>
</div>

<style>
  .messages-page {
    max-width: 800px;
  }

  .page-header {
    margin-bottom: 1.5rem;
  }

  .page-header-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }

  /* Keep the invitations still when auto-read replaces the action with a shorter status. */
  .read-label { display: grid; align-items: center; }
  .read-label span, .read-label::before { grid-area: 1 / 1; }
  .read-label::before { content: attr(data-action); visibility: hidden; }
  .page-header-row :global(.btn-ghost) { border: 2px solid transparent; }

  h1 {
    font-size: 1.75rem;
    font-weight: 700;
    margin-bottom: 0.25rem;
  }

  .description {
    color: var(--muted-foreground);
    font-size: 0.9375rem;
  }

  /* States */
  .loading-state,
  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 3rem 2rem;
    text-align: center;
    background: var(--background);
    border-radius: var(--radius-md);
  }

  .loading-spinner {
    width: 2rem;
    height: 2rem;
    border: 3px solid var(--border);
    border-top-color: var(--primary);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    margin-bottom: 0.75rem;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .empty-icon {
    color: var(--muted-foreground);
    margin-bottom: 0.75rem;
  }

  .empty-state h2 {
    font-size: 1rem;
    font-weight: 600;
    margin-bottom: 0.25rem;
    color: var(--foreground);
  }

  .empty-state p {
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  /* Notifications List */
  .notifications-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .notification-card {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    transition: border-color 0.15s ease;
  }

  .messages-page :global(button) { min-height: 2.75rem; white-space: normal; }
  .audience {
    margin-top: 0.625rem;
    color: var(--foreground);
    font-size: 0.875rem;
    line-height: 1.55;
  }

  .audience strong { display: block; font-weight: 600; }
  .notification-card:focus-within { border-color: var(--primary-text); }

  .notification-unread {
    background: var(--primary-subtle);
    border-color: var(--primary);
  }

  .notification-processed {
    border-color: var(--border);
  }

  .joined-link {
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
    color: var(--primary-text);
    text-decoration: underline;
    font-weight: 600;
  }

  .notification-error {
    color: var(--destructive-text);
    font-size: 0.875rem;
  }

  .notification-icon {
    font-size: 1.5rem;
    flex-shrink: 0;
  }

  .notification-row {
    display: flex;
    align-items: flex-start;
    gap: 0.75rem;
  }

  .notification-content {
    overflow-wrap: anywhere;
    max-width: 100%;
    flex: 1;
    min-width: 0;
  }

  .notification-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 0.5rem;
    margin-bottom: 0.25rem;
  }

  .notification-title {
    font-size: 0.9375rem;
    font-weight: 600;
    color: var(--foreground);
  }

  .notification-time {
    font-size: 0.75rem;
    color: var(--muted-foreground);
    flex-shrink: 0;
  }

  .notification-message {
    font-size: 0.875rem;
    color: var(--muted-foreground);
    margin: 0;
  }

  .notification-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: 0.5rem;
  }

  .notification-status {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
    font-weight: 500;
    margin: 0.5rem 0 0;
  }

  @media (max-width: 390px) {
    .page-header-row :global(svg) { display: none; }
    .page-header-row :global(button) { padding-inline: 0.625rem; }
  }

  @media (max-width: 640px) {
    h1 {
      font-size: 1.375rem;
    }

    .page-header { margin-bottom: 1rem; }
    .page-header-row { gap: 0.5rem; flex-wrap: wrap; }
    .description { display: none; }

    .notification-icon { display: none; }
    .notification-actions :global(button) { flex: 1 1 auto; }

    .notification-header {
      align-items: baseline;
      flex-wrap: wrap;
      gap: 0.25rem 0.5rem;
    }

    .notification-actions {
      justify-content: flex-start;
    }
  }
</style>
