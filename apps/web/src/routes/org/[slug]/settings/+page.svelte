<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { toast } from '$lib/components/ui/toast-store';
  import { goto, invalidateAll } from '$app/navigation';
  import type { PageData } from './$types';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import SettingsSection from '$lib/components/settings/SettingsSection.svelte';
  import Modal, { dialogTrigger } from '$lib/components/ui/Modal.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import { getUiCopy } from '$lib/i18n/ui';

  let { data }: { data: PageData } = $props();
  const org = $derived({ ...data.settingsOrg, ...data.profile });
  const slug = $derived(org.slug);
  const isOwner = $derived(data.orgRole === 'owner');
  let ready = $state(false);
  onMount(() => { ready = true; });
  let showDeleteConfirm = $state(false);
  let deleteConfirmText = $state('');
  let deleting = $state(false);
  let deleteConflict = $state(false);
  const deleteBlocked = $derived(org.hasSkills || deleteConflict);
  let deleteError = $state<string | null>(null);
  let connecting = $state(false);
  let connectError = $state<string | null>(null);
  let showEditDialog = $state(false);
  let editDisplayName = $state('');
  let editDescription = $state('');
  let editAvatarUrl = $state('');
  let attempted = $state(false);
  const missingName = $derived(attempted && !editDisplayName.trim());
  const invalidAvatar = $derived.by(() => {
    const url = editAvatarUrl.trim();
    if (!attempted || !url) return false;
    try {
      return url.length > 2048 || new URL(url).protocol !== 'https:';
    } catch {
      return true;
    }
  });
  let saving = $state(false);
  let editError = $state<string | null>(null);
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));
  const ui = $derived(getUiCopy(i18n.locale()));

  async function handleConnectGitHub() {
    if (connecting || !org.primaryOwner || org.visibility !== 'public') return;

    connecting = true;
    connectError = null;
    try {
      const res = await fetch(`/api/orgs/${slug}/verify`, { signal: AbortSignal.timeout(20_000), method: 'POST' });
      const data = await res.json() as { message?: string };
      if (res.ok) {
        await invalidateAll();
      } else {
        connectError = data.message || copy.orgProfile.connectFailed;
      }
    } catch {
      connectError = copy.orgProfile.connectFailed;
    } finally {
      connecting = false;
    }
  }

  function openEditDialog() {
    attempted = false;
    editDisplayName = org.displayName || org.name || '';
    editDescription = org.description || '';
    editAvatarUrl = org.avatarUrl || '';
    editError = null;
    showEditDialog = true;
  }

  function closeEditDialog() {
    showEditDialog = false;
    editError = null;
  }

  async function handleSaveProfile() {
    if (saving) return;

    attempted = true;
    editError = null;
    if (missingName || invalidAvatar) {
      await tick();
      document.getElementById(missingName ? 'edit-display-name' : 'edit-avatar-url')?.focus();
      return;
    }

    saving = true;
    try {
      const res = await fetch(`/api/orgs/${slug}`, {
        signal: AbortSignal.timeout(20_000),
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          displayName: editDisplayName.trim(),
          // Empty strings clear these optional fields on the server.
          description: editDescription.trim(),
          avatarUrl: editAvatarUrl.trim(),
        }),
      });
      if (res.ok) {
        showEditDialog = false;
        await invalidateAll().catch(() => toast(copy.skillManage.refreshFailed, 'error'));
      } else {
        editError = organizationError(res.status, copy.orgProfile.updateFailed);
      }
    } catch {
      editError = copy.orgProfile.updateFailed;
    } finally {
      saving = false;
    }
  }

  function organizationError(status: number, fallback: string) {
    if ([401, 403, 404].includes(status)) {
      void invalidateAll().catch(() => {});
      return status === 401 ? copy.organizations.signInAgain : copy.organizations.noAccess;
    }
    return fallback;
  }

  async function handleDeleteOrg() {
    if (deleting || deleteBlocked || !org.primaryOwner || deleteConfirmText !== org.slug) return;

    deleting = true;
    deleteError = null;
    try {
      const res = await fetch(`/api/orgs/${slug}`, { signal: AbortSignal.timeout(20_000), method: 'DELETE' });
      if (res.ok) {
        await goto(i18n.href('/user/organizations'), { invalidateAll: true, replaceState: true });
      } else {
        if (res.status === 409) {
          deleteConflict = true;
          deleteConfirmText = '';
          void invalidateAll().catch(() => {});
        } else {
          deleteError = organizationError(res.status, copy.orgProfile.deleteFailed);
        }
      }
    } catch {
      deleteError = copy.orgProfile.deleteFailed;
    } finally {
      deleting = false;
    }
  }
</script>

<div class="profile-page">
  <div class="page-header">
    <h1>{copy.orgProfile.title}</h1>
    <span class="profile-visibility">{org.visibility === 'private' ? ui.visibility.private : ui.visibility.public}</span>
    <p class="description">{copy.orgProfile.description}</p>
  </div>

  <SettingsSection mobileLayout="content" title={copy.orgProfile.sectionTitle} description={org.visibility === 'private' ? copy.organizations.profileHint : copy.orgProfile.sectionDescription}>
    <div class="profile-card">
      <Avatar
        src={org.avatarUrl}
        alt={org.displayName || org.name}
        fallback={org.slug}
        size="lg"
      />
      <div class="profile-info">
        <h3 class="profile-name">{org.displayName || org.name}</h3>
        <p class="profile-slug">@{org.slug}</p>
        {#if org.description}
          <p class="profile-description">{org.description}</p>
        {/if}
        {#if org.visibility === 'private'}
          <p class="profile-description private-label">{copy.organizations.privateOrganization}</p>
        {:else if org.verified}
          <span class="verified-badge">
            <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
              <path d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
            </svg>
            {ui.badges.verified}
          </span>
        {/if}
      </div>
      <div class="profile-actions">
        {#if isOwner}
          <Button variant="ghost" size="sm" aria-haspopup="dialog" onclick={dialogTrigger(openEditDialog)} disabled={!ready}>
            <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
              <path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L10.582 16.07a4.5 4.5 0 01-1.897 1.13L6 18l.8-2.685a4.5 4.5 0 011.13-1.897l8.932-8.931z" />
            </svg>
            {copy.orgProfile.editAction}
          </Button>
        {/if}
        <Button variant="cute" size="sm" href={i18n.href(`/org/${slug}`)}>
          {org.visibility === 'private' ? copy.organizations.viewOrganization : copy.orgProfile.viewPublicProfile}
          <svg class="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
          </svg>
        </Button>
      </div>
    </div>
  </SettingsSection>

  {#if org.visibility === 'private'}
    <SettingsSection title={copy.organizations.visibility} description={copy.organizations.privateHint}>
      <p class="profile-description">{copy.organizations.visibilityFixed}</p>
    </SettingsSection>
  {:else}
    <!-- GitHub Connection -->
    <SettingsSection title={copy.orgProfile.githubConnection} description={copy.orgProfile.githubConnectionDescription}>
      {#if org.githubConnected}
        <div class="github-card">
          <div class="github-icon">
            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
              <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
            </svg>
          </div>
          <div class="github-info">
            <h4>{copy.orgProfile.githubOrganization}</h4>
            <p>{i18n.t(copy.orgProfile.connectedAs, { slug: org.slug })}</p>
          </div>
          <span class="connection-status connected">{ui.badges.connected}</span>
        </div>
      {:else}
        <div class="github-card not-connected">
          <div class="github-icon disconnected">
            <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
              <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
            </svg>
          </div>
          <div class="github-info">
            <h4>{copy.orgProfile.connectTitle}</h4>
            <p>{copy.orgProfile.connectDescription}</p>
            {#if connectError}
              <p class="connect-error">{connectError}</p>
            {/if}
          </div>
          <Button variant="cute" size="sm" onclick={handleConnectGitHub} disabled={!ready || connecting || !org.primaryOwner}>
            <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
              <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
            </svg>
            {connecting ? messages.common.processing : copy.orgProfile.connectAction}
          </Button>
        </div>
      {/if}
    </SettingsSection>
  {/if}

  {#if org.primaryOwner}
    <SettingsSection title={copy.orgProfile.dangerZone} danger>
      <div class="danger-card">
        <div class="danger-info">
          <h4>{copy.orgProfile.deleteOrganization}</h4>
          <p id="org-delete-hint">
            {org.hasSkills ? copy.orgProfile.deleteRequiresNoSkills : copy.orgProfile.deleteOrganizationDescription}
          </p>
        </div>
        <Button
          variant="danger"
          size="sm"
          aria-haspopup="dialog"
          aria-describedby="org-delete-hint"
          onclick={dialogTrigger(() => {
            deleteError = null;
            deleteConflict = false;
            deleteConfirmText = '';
            showDeleteConfirm = true;
          })}
          disabled={!ready || org.hasSkills}
        >
          {messages.common.delete}
        </Button>
      </div>
    </SettingsSection>
  {/if}
</div>

<!-- Edit Profile Dialog -->
{#if showEditDialog}
  <Modal titleId="edit-dialog-title" onClose={closeEditDialog} busy={saving}>
    <form class="dialog" method="post" novalidate onsubmit={event => { event.preventDefault(); void handleSaveProfile(); }}>
      <h2 id="edit-dialog-title" class="edit-dialog-title">{copy.orgProfile.editDialogTitle}</h2>
      <div class="form-group">
        <label for="edit-display-name">{copy.orgProfile.displayNameLabel}</label>
        <input
          id="edit-display-name" required
          aria-invalid={missingName} aria-describedby={missingName ? 'edit-name-error' : undefined}
          type="text"
          bind:value={editDisplayName}
          placeholder={org.name}
          class="edit-input"
          maxlength="100"
          disabled={saving}
        />
        {#if missingName}
          <p class="field-error" id="edit-name-error">{copy.orgProfile.displayNameRequired}</p>
        {/if}
      </div>
      <div class="form-group">
        <label for="edit-description">{copy.orgProfile.descriptionLabel}</label>
        <textarea
          id="edit-description"
          bind:value={editDescription}
          placeholder={copy.orgProfile.descriptionPlaceholder}
          class="edit-input edit-textarea"
          maxlength="500"
          rows="3"
          disabled={saving}
        ></textarea>
      </div>
      <div class="form-group">
        <label for="edit-avatar-url">{copy.orgProfile.avatarUrlLabel}</label>
        <input
          id="edit-avatar-url"
          type="url" autocapitalize="none" spellcheck="false"
          aria-invalid={invalidAvatar} aria-describedby={invalidAvatar ? 'edit-avatar-error' : undefined}
          bind:value={editAvatarUrl}
          placeholder={copy.orgProfile.avatarUrlPlaceholder}
          class="edit-input"
          disabled={saving}
        />
        {#if invalidAvatar}
          <p class="field-error" id="edit-avatar-error">{copy.orgProfile.invalidAvatar}</p>
        {/if}
      </div>
      {#if editError}
        <p class="edit-error" role="alert">{editError}</p>
      {/if}
      <div class="dialog-actions">
        <Button variant="ghost" onclick={closeEditDialog} disabled={saving}>
          {messages.common.cancel}
        </Button>
        <Button variant="cute" type="submit" disabled={saving}>
          {saving ? messages.common.processing : copy.orgProfile.saveAction}
        </Button>
      </div>
    </form>
  </Modal>
{/if}

{#if showDeleteConfirm}
  <Modal titleId="delete-dialog-title" onClose={() => showDeleteConfirm = false} busy={deleting}>
    <div class="dialog">
      <h2 id="delete-dialog-title" tabindex="-1">{copy.orgProfile.deleteDialogTitle}</h2>
      <p class="confirm-target">{org.displayName || org.name}</p>
      <p class="dialog-warning">
        {copy.orgProfile.deleteDialogWarning}
      </p>
      <ul class="delete-list">
        <li>{copy.orgProfile.deleteSkills}</li>
        <li>{copy.orgProfile.deleteTokens}</li>
        <li>{copy.orgProfile.deleteMembers}</li>
      </ul>
      <label class="dialog-confirm-text" for="delete-confirm-slug">
        {copy.orgProfile.typeSlugToConfirm}
        <code>{org.slug}</code>
      </label>
      <input id="delete-confirm-slug" autocomplete="off" spellcheck="false" autocapitalize="none"
        type="text"
        bind:value={deleteConfirmText}
        oninput={() => deleteError = null}
        class="confirm-input"
        disabled={deleting || deleteBlocked}
      />
      {#if deleteBlocked || deleteError}
        <p class="delete-error" role="alert">{deleteBlocked ? copy.orgProfile.deleteRequiresNoSkills : deleteError}</p>
      {/if}
      <div class="dialog-actions">
        <Button variant="ghost" onclick={() => { showDeleteConfirm = false; deleteConfirmText = ''; }} disabled={deleting}>
          {messages.common.cancel}
        </Button>
        <button
          class="delete-btn"
          onclick={handleDeleteOrg}
          disabled={deleting || deleteBlocked || !org.primaryOwner || deleteConfirmText !== org.slug}
        >
          {deleting ? messages.common.deleting : copy.orgProfile.deleteOrganization}
        </button>
      </div>
    </div>
  </Modal>
{/if}

<style>
  .profile-page {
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

  .profile-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    background: var(--background);
    border-radius: var(--radius-md);
  }

  .profile-info {
    overflow-wrap: anywhere;
    flex: 1;
    min-width: 0;
  }

  .profile-actions {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    flex-shrink: 0;
  }

  .profile-name {
    font-size: 1.125rem;
    font-weight: 600;
    margin-bottom: 0.125rem;
  }

  .profile-slug {
    font-size: 0.875rem;
    color: var(--muted-foreground);
    margin-bottom: 0.25rem;
  }

  .profile-description {
    font-size: 0.875rem;
    color: var(--muted-foreground);
    margin-bottom: 0.5rem;
  }

  .profile-visibility, .verified-badge {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--primary-text);
    background: var(--primary-subtle);
    padding: 0.25rem 0.5rem;
    border-radius: var(--radius-full);
  }

  .profile-visibility { display: none; }

  /* GitHub Card */
  .github-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1rem;
    background: var(--background);
    border-radius: var(--radius-md);
  }

  .github-icon {
    width: 2.5rem;
    height: 2.5rem;
    border-radius: var(--radius-md);
    display: flex;
    align-items: center;
    justify-content: center;
    background: #24292e;
    color: white;
    flex-shrink: 0;
  }

  .github-info {
    flex: 1;
  }

  .github-info h4 {
    font-size: 0.9375rem;
    font-weight: 600;
    margin-bottom: 0.125rem;
  }

  .github-info p {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
  }

  .connect-error {
    color: var(--destructive-text);
    margin-top: 0.5rem;
  }

  .connection-status {
    font-size: 0.75rem;
    font-weight: 500;
    padding: 0.25rem 0.75rem;
    border-radius: var(--radius-full);
  }

  .connection-status.connected {
    background: rgba(34, 197, 94, 0.1);
    color: var(--success-text);
    border: 2px solid #22c55e;
    box-shadow: 2px 2px 0 0 oklch(55% 0.18 145);
  }

  /* Not Connected State */
  .github-card.not-connected {
    border: 2px dashed var(--border);
    background: var(--muted);
  }

  .github-icon.disconnected {
    background: var(--muted-foreground);
    opacity: 0.5;
  }

  /* Danger Card */
  .danger-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 1rem;
    background: rgba(239, 68, 68, 0.05);
    border: 1px solid rgba(239, 68, 68, 0.2);
    border-radius: var(--radius-md);
  }

  .danger-info {
    flex: 1;
    min-width: 0;
  }

  .danger-info h4 {
    font-size: 0.9375rem;
    font-weight: 600;
    margin-bottom: 0.25rem;
  }

  .danger-info p {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
    margin: 0;
  }

  .delete-error {
    color: var(--destructive-text);
    margin-top: 0.5rem;
  }

  .dialog h2 {
    font-size: 1.25rem;
    font-weight: 600;
    margin-bottom: 1rem;
    color: var(--destructive-text);
  }

  .dialog h2.edit-dialog-title {
    color: var(--foreground);
  }

  /* Edit Profile Dialog */
  .form-group {
    margin-bottom: 1rem;
  }

  .form-group label {
    display: block;
    font-size: 0.875rem;
    font-weight: 500;
    margin-bottom: 0.5rem;
  }

  .edit-input {
    width: 100%;
    padding: 0.75rem;
    border: 2px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--background);
    color: var(--foreground);
    font-size: 1rem;
    font-family: inherit;
    box-shadow: 0 3px 0 0 oklch(75% 0.02 85);
    transition: all 0.15s ease;
    box-sizing: border-box;
  }

  :global(.dark) .edit-input {
    box-shadow: 0 3px 0 0 oklch(25% 0.02 85);
  }

  .edit-input:focus {
    border-color: var(--primary);
    box-shadow: 0 1px 0 0 var(--primary);
    transform: translateY(2px);
  }

  .edit-input:focus-visible, .confirm-input:focus-visible {
    outline: 2px solid var(--foreground);
    outline-offset: 2px;
  }

  .edit-textarea {
    resize: vertical;
    min-height: 4.5rem;
  }

  .edit-input[aria-invalid="true"] { border-color: var(--destructive-text); }

  .field-error {
    margin-top: 0.5rem;
    font-size: 0.875rem;
    color: var(--destructive-text);
  }

  .edit-error {
    font-size: 0.875rem;
    color: var(--destructive-text);
    margin-bottom: 1rem;
  }

  .confirm-target { font-weight: 600; margin-bottom: 0.375rem; }

  .dialog-warning {
    font-size: 0.9375rem;
    margin-bottom: 0.75rem;
  }

  .delete-list {
    list-style-type: disc;
    margin: 0 0 1rem 1.25rem;
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  .delete-list li {
    margin-bottom: 0.25rem;
  }

  .dialog-confirm-text {
    display: block;
    font-size: 0.875rem;
    margin-bottom: 0.5rem;
  }

  .dialog-confirm-text code {
    display: block;
    margin-top: 0.375rem;
    user-select: all;
    font-weight: 600;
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
    border-color: #ef4444;
    box-shadow: 0 1px 0 0 #ef4444;
    transform: translateY(2px);
  }

  .dialog-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.75rem;
  }

  .delete-btn {
    min-height: 44px;
    padding: 0.625rem 1.25rem;
    background: var(--destructive-text);
    color: var(--background);
    border: none;
    border-radius: var(--radius-md);
    font-size: 0.875rem;
    font-weight: 500;
    cursor: pointer;
    transition: background 0.15s;
  }

  .delete-btn:hover:not(:disabled) {
    background: #dc2626;
  }

  .delete-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  @media (max-width: 640px) {
    h1 {
      font-size: 1.375rem;
    }

    .page-header {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-bottom: 0.75rem;
    }

    .profile-visibility { display: inline-flex; }

    /* The organization link above the tabs already shows the identity. */
    .page-header .description, .profile-name, .profile-slug, .private-label,
    .profile-card :global(.avatar-container) { display: none; }

    .profile-card {
      display: block;
      padding: 0;
      background: transparent;
    }

    .profile-actions {
      margin-top: 0.75rem;
      flex-flow: row wrap;
      align-items: center;
      justify-content: flex-end;
    }

    .github-card {
      flex-direction: column;
      text-align: center;
    }

    .github-card.not-connected {
      text-align: center;
    }

    .danger-card {
      flex-direction: column;
      align-items: stretch;
    }

    .danger-card :global(button) {
      width: 100%;
    }
  }
</style>
