<script lang="ts">
  import Button from '$lib/components/ui/Button.svelte';
  import Modal, { dialogTrigger } from '$lib/components/ui/Modal.svelte';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import { useSession, signOut } from '$lib/auth-client';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import { getUiCopy } from '$lib/i18n/ui';

  const session = useSession();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));
  const ui = $derived(getUiCopy(i18n.locale()));

  let target = $state<{ id: string; name: string } | null>(null);
  let deleteConfirmText = $state('');
  let deleting = $state(false);
  let deleteError = $state<'sessionChanged' | 'deleteFailed' | null>(null);
  const sameAccount = $derived(!!target && target.id === $session.data?.user?.id && target.name === $session.data.user.name);
  const canDelete = $derived(sameAccount && !deleting && deleteError !== 'sessionChanged'
    && !!target?.name && deleteConfirmText === target.name);

  function closeDeleteDialog() {
    target = null;
    deleteConfirmText = '';
    deleteError = null;
  }

  function openDeleteDialog() {
    const user = $session.data?.user;
    if (!user?.name || deleting) return;
    closeDeleteDialog();
    target = { id: user.id, name: user.name };
  }

  async function handleDeleteAccount() {
    if (!target || !canDelete) return;
    deleting = true;
    deleteError = null;
    deleteConfirmText = '';
    try {
      const res = await fetch('/api/account', {
        method: 'DELETE',
        headers: { 'X-SkillsCat-Account-Id': target.id },
        redirect: 'error',
      });
      if (!res.ok) {
        deleteError = [401, 409].includes(res.status) ? 'sessionChanged' : 'deleteFailed';
        return;
      }
      const result = await res.json();
      if (!result || typeof result !== 'object' || !('success' in result) || result.success !== true) {
        deleteError = 'deleteFailed';
        return;
      }
      closeDeleteDialog();
      // The endpoint has already removed the sessions. Leave the private
      // page even if clearing the browser cookie fails.
      await signOut().catch(() => undefined);
      window.location.replace(i18n.href('/'));
    } catch {
      deleteError = 'deleteFailed';
    } finally {
      deleting = false;
    }
  }
</script>

<svelte:window onpagehide={closeDeleteDialog} />

<svelte:head>
  <title>{copy.account.title} - {messages.settingsLayout.title} - SkillsCat</title>
</svelte:head>

<div class="account-page">
  <div class="page-header">
    <h1>{copy.account.title}</h1>
    <p class="description">{copy.account.description}</p>
  </div>

  <!-- Profile Section -->
  <section class="section">
    <h2>{copy.account.profile}</h2>
    {#if $session.data?.user}
      <div class="profile-card">
        <Avatar
          src={$session.data.user.image}
          fallback={$session.data.user.name}
          alt={$session.data.user.name || messages.userMenu.userAlt}
          size="lg"
        />
        <div class="profile-info">
          <h3 class="profile-name">{$session.data.user.name}</h3>
          <p class="profile-email">{$session.data.user.email}</p>
        </div>
        <Button
          variant="cute"
          size="sm"
          href={i18n.href(`/u/${encodeURIComponent($session.data.user.name)}`)}
        >
          {copy.account.viewPublicProfile}
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
          </svg>
        </Button>
      </div>
    {/if}
  </section>

  <!-- Connected Accounts -->
  <section class="section">
    <h2>{copy.account.connectedAccounts}</h2>
    <div class="connected-accounts">
      <div class="account-item">
        <div class="account-icon github">
          <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
            <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
          </svg>
        </div>
        <div class="account-info">
          <h3>{ui.badges.github}</h3>
        </div>
        <span class="account-status connected">{ui.badges.connected}</span>
      </div>
    </div>
  </section>

  <!-- Danger Zone -->
  <section class="section danger-section">
    <h2>{copy.account.dangerZone}</h2>
    <div class="danger-card">
      <div class="danger-content">
        <div>
          <h3>{copy.account.deleteAccount}</h3>
          <p>{copy.account.deleteAccountDescription}</p>
        </div>
        <Button variant="danger" size="sm" aria-haspopup="dialog" onclick={dialogTrigger(openDeleteDialog)}
          disabled={!$session.data?.user?.name || deleting}>
          {copy.account.deleteAccount}
        </Button>
      </div>
    </div>
  </section>
</div>

{#if target}
  <Modal titleId="delete-dialog-title" onClose={closeDeleteDialog} busy={deleting} compact>
    <div class="dialog">
      <h2 id="delete-dialog-title" tabindex="-1">{copy.account.deleteDialogTitle}</h2>
      <p class="dialog-warning">{copy.account.deleteDialogWarning}</p>
      <ul class="delete-list">
        <li>{copy.account.deleteSessions}</li>
        <li>{copy.account.deleteFavorites}</li>
        <li>{copy.account.deletePrivateSkills}</li>
        <li>{copy.account.deleteMemberships}</li>
      </ul>
      <div class="dialog-note">
        <p>{copy.account.deleteOrganizationImpact}</p>
        <p>{copy.account.deleteNote}</p>
      </div>
      <label class="dialog-confirm-text" for="confirm-account">
        {i18n.t(copy.account.typeUsernameToConfirm, { username: target.name })}
      </label>
      <input
        id="confirm-account"
        type="text"
        bind:value={deleteConfirmText}
        autocomplete="off"
        autocapitalize="none"
        spellcheck={false}
        class="confirm-input"
        disabled={deleting || !sameAccount || deleteError === 'sessionChanged'}
      />
      {#if !sameAccount || deleteError}
        <p class="delete-error" role="alert">
          {sameAccount && deleteError === 'deleteFailed' ? copy.account.deleteFailed : copy.account.sessionChanged}
        </p>
      {/if}
      <div class="dialog-actions">
        <Button variant="ghost" onclick={closeDeleteDialog} disabled={deleting}>{messages.common.cancel}</Button>
        <Button variant="danger" onclick={handleDeleteAccount} disabled={!canDelete}>
          {deleting ? messages.common.deleting : copy.account.deleteAccount}
        </Button>
      </div>
    </div>
  </Modal>
{/if}

<style>
  .account-page {
    overflow-wrap: anywhere;
    max-width: 800px;
  }

  .page-header {
    margin-bottom: 2rem;
  }

  h1 {
    font-size: 1.75rem;
    font-weight: 700;
    margin-bottom: 0.25rem;
  }

  .description {
    color: var(--muted-foreground);
    font-size: 0.9375rem;
  }

  .section {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 1.5rem;
    margin-bottom: 1.5rem;
  }

  .section h2 {
    font-size: 1.125rem;
    font-weight: 600;
    margin-bottom: 0.5rem;
  }

  .profile-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    background: var(--background);
    border-radius: var(--radius-md);
  }

  .profile-info {
    flex: 1;
    min-width: 0;
  }

  .profile-name {
    font-size: 1.125rem;
    font-weight: 600;
    margin-bottom: 0.125rem;
  }

  .profile-email {
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  .connected-accounts {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .account-item {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    background: var(--background);
    border-radius: var(--radius-md);
  }

  .account-icon {
    width: 2.5rem;
    height: 2.5rem;
    border-radius: var(--radius-md);
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .account-icon.github {
    background: #24292e;
    color: white;
  }

  .account-info {
    min-width: 0;
    flex: 1;
  }

  .account-info h3 {
    font-size: 0.9375rem;
    font-weight: 600;
  }

  .account-status {
    font-size: 0.75rem;
    font-weight: 500;
    padding: 0.25rem 0.75rem;
    border-radius: var(--radius-full);
  }

  .account-status.connected {
    background: rgba(34, 197, 94, 0.1);
    color: var(--success-text);
    border: 2px solid #22c55e;
    box-shadow: 2px 2px 0 0 oklch(55% 0.18 145);
  }

  .danger-section {
    border-color: rgba(239, 68, 68, 0.3);
  }

  .danger-section h2 {
    color: var(--destructive-text);
  }

  .danger-card {
    padding: 1rem;
    background: rgba(239, 68, 68, 0.05);
    border: 1px solid rgba(239, 68, 68, 0.2);
    border-radius: var(--radius-md);
  }

  .danger-content {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
  }

  .danger-content h3 {
    font-size: 0.9375rem;
    font-weight: 600;
    margin-bottom: 0.25rem;
  }

  .danger-content p {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
  }

  /* Dialog */
  .dialog h2 {
    font-size: 1.25rem;
    font-weight: 600;
    margin-bottom: 1rem;
    color: var(--destructive-text);
  }

  .dialog-warning {
    font-size: 0.9375rem;
    margin-bottom: 0.75rem;
  }

  .delete-list {
    margin: 0 0 1rem 1.25rem;
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  .delete-list li {
    margin-bottom: 0.25rem;
  }

  .dialog-note {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
    background: var(--muted);
    padding: 0.75rem;
    border-radius: var(--radius-md);
    margin-bottom: 1rem;
    line-height: 1.5;
  }

  .dialog-note p + p { margin-top: 0.5rem; }
  .delete-error { color: var(--destructive-text); font-size: 0.875rem; margin-bottom: 0.875rem; }
  .dialog-confirm-text {
    display: block;
    font-size: 0.875rem;
    margin-bottom: 0.5rem;
  }

  .confirm-input {
    width: 100%;
    padding: 0.75rem;
    border: 2px solid rgba(239, 68, 68, 0.3);
    border-radius: var(--radius-md);
    background: var(--background);
    color: var(--foreground);
    font-size: 1rem;
    margin-bottom: 1rem;
    box-shadow: 0 3px 0 0 oklch(75% 0.02 85);
    transition: all 0.15s ease;
  }

  :global(.dark) .confirm-input {
    box-shadow: 0 3px 0 0 oklch(25% 0.02 85);
  }

  .confirm-input:focus {
    outline: 2px solid var(--foreground);
    outline-offset: 2px;
    border-color: var(--destructive-text);
    box-shadow: 0 1px 0 0 #ef4444;
    transform: translateY(2px);
  }

  .dialog-actions :global(.btn) { max-width: 100%; }
  .dialog-actions :global(.btn-content) { min-width: 0; overflow-wrap: anywhere; }

  .dialog-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.75rem;
  }

  @media (max-width: 640px) {
    .page-header { margin-bottom: 1rem; }
    .page-header .description { display: none; }

    h1 {
      font-size: 1.375rem;
    }

    .section {
      padding: 1rem;
    }

    .profile-card {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr);
      gap: 0.75rem;
      padding: 0;
      background: transparent;
    }

    .profile-card :global(.avatar-container) { max-width: 2.5rem; max-height: 2.5rem; }
    .profile-card :global(.btn) {
      grid-column: 1 / -1;
      min-height: 2.75rem;
      white-space: normal;
    }

    .account-item {
      padding: 0;
      gap: 0.75rem;
      flex-wrap: wrap;
      background: transparent;
    }
    .account-info { flex: 1 0 max-content; }

    .danger-content {
      flex-direction: column;
      align-items: stretch;
    }

    .danger-content :global(button) {
      width: 100%;
      min-height: 2.75rem;
    }
  }
</style>
