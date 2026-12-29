<script lang="ts">
  import type { PageData } from './$types';
  import { onMount, tick } from 'svelte';
  import { goto } from '$app/navigation';
  import CopyButton from '$lib/components/ui/CopyButton.svelte';
  import Modal, { dialogTrigger } from '$lib/components/ui/Modal.svelte';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ErrorState from '$lib/components/feedback/ErrorState.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import { getUiCopy } from '$lib/i18n/ui';

  interface Org {
    id: string;
    name: string;
    slug: string;
    displayName: string;
    description?: string;
    avatarUrl?: string;
    visibility: 'public' | 'private';
    verified: boolean;
    role: string;
  }

  interface Props {
    data: PageData;
  }

  let { data }: Props = $props();

  const serverOrganizations = $derived(data.organizations);
  let localOrganizations = $state<Org[] | null>(null);
  const orgs = $derived(localOrganizations ?? serverOrganizations);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let ready = $state(false);
  onMount(() => { ready = true; });
  let showCreateDialog = $state(false);
  let creating = $state(false);
  let createError = $state<string | null>(null);
  let newOrgName = $state('');
  let newOrgSlug = $state('');
  let slugEdited = $state(false);
  let visibility = $state<'public' | 'private' | ''>('');
  let attempted = $state(false);
  let checkedSlug = $state(false);
  let addressConflict = $state(false);
  let createKey = $state('');
  const isPrivate = $derived(visibility === 'private');
  const slugValid = $derived(/^[a-z0-9_-]{2,39}$/i.test(newOrgSlug));
  const nameMissing = $derived(attempted && !newOrgName.trim());
  const needsAudience = $derived(attempted && !visibility);
  const slugError = $derived(visibility === 'public' && (addressConflict || ((checkedSlug || attempted) && !slugValid)));
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));
  const ui = $derived(getUiCopy(i18n.locale()));

  $effect(() => {
    serverOrganizations;
    localOrganizations = null;
    loading = false;
  });

  async function loadOrgs() {
    loading = true;
    error = null;
    try {
      const res = await fetch('/api/orgs');
      if (res.ok) {
        const data = await res.json() as { organizations?: Org[] };
        localOrganizations = data.organizations || [];
      } else {
        error = copy.organizations.failedToLoad;
      }
    } catch {
      error = copy.organizations.failedToLoad;
    } finally {
      loading = false;
    }
  }

  async function openCreateDialog() {
    newOrgName = '';
    newOrgSlug = '';
    slugEdited = false;
    visibility = '';
    attempted = checkedSlug = addressConflict = false;
    createError = null;
    createKey = crypto.randomUUID();
    showCreateDialog = true;
    // Browsers can focus the scrollable region first on short viewports.
    await tick();
    document.getElementById('org-name')?.focus({ preventScroll: true });
  }

  async function createOrg() {
    if (creating) return;
    attempted = true;
    if (nameMissing || needsAudience || slugError) {
      await tick();
      document.getElementById(nameMissing ? 'org-name' : needsAudience ? 'org-private' : 'org-slug')?.focus();
      return;
    }

    creating = true;
    createError = null;
    try {
      const res = await fetch('/api/orgs', {
        signal: AbortSignal.timeout(20_000),
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newOrgName.trim(),
          // An older server should reject the empty public slug rather
          // than create a public profile for a private team.
          slug: isPrivate ? '' : newOrgSlug.toLowerCase(),
          visibility,
          requestId: isPrivate ? createKey : undefined,
        }),
      });

      if (res.ok) {
        // A failed navigation after creation should never offer another write.
        showCreateDialog = false;
        try {
          const result = await res.json() as { slug?: string };
          if (result.slug) {
            await goto(i18n.href(`/org/${encodeURIComponent(result.slug)}`), { invalidateAll: true });
            return;
          }
        } catch { /* Fall back to the refreshed list. */ }
        await loadOrgs();
      } else if (!isPrivate && res.status === 409) {
        addressConflict = true;
      } else {
        createError = res.status === 401 ? copy.organizations.signInAgain
          : !isPrivate && res.status === 403 ? copy.orgProfile.connectFailed
          : copy.organizations.createFailed;
      }
    } catch {
      createError = copy.organizations.createFailed;
    } finally {
      creating = false;
      if (addressConflict || createError) {
        await tick();
        document.getElementById(addressConflict ? 'org-slug' : 'create-error')?.focus();
      }
    }
  }

  function generateSlug(name: string): string {
    return name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  }

  function handleNameChange(e: Event) {
    const target = e.target as HTMLInputElement;
    newOrgName = target.value;
    createError = null;
    if (!slugEdited) addressConflict = false;
    if (!slugEdited) newOrgSlug = generateSlug(target.value).slice(0, 39);
  }

  function getRoleLabel(role: string): string {
    switch (role) {
      case 'owner':
        return ui.badges.owner;
      default:
        return ui.badges.member;
    }
  }
</script>

<svelte:head>
  <title>{copy.organizations.title} - {messages.settingsLayout.title} - SkillsCat</title>
</svelte:head>

<div class="orgs-page">
  <div class="page-header">
    <div>
      <h1>{copy.organizations.title}</h1>
      <p class="description">{copy.organizations.description}</p>
    </div>
    <Button variant="cute" aria-haspopup="dialog" onclick={dialogTrigger(openCreateDialog)} disabled={!ready}>
      <span class="full-label">{copy.organizations.createOrganization}</span>
      <span class="short-label">{messages.common.create}</span>
    </Button>
  </div>

  {#if data.currentUser}
    <details class="member-id">
      <summary>{copy.orgMembers.myId}</summary>
      <p>{copy.orgMembers.idHelp}</p>
      <div class="member-id-value">
        <code>user:{data.currentUser.id}</code>
        <CopyButton text={`user:${data.currentUser.id}`} size="sm" showLabel label={copy.orgMembers.copyId} />
      </div>
    </details>
  {/if}

  {#if loading}
    <div class="loading-state">
      <div class="loading-spinner"></div>
      <p>{copy.organizations.loading}</p>
    </div>
  {:else if error}
    <ErrorState
      title={copy.organizations.failedToLoad}
      message={error}
      primaryActionText={messages.common.tryAgain}
      primaryActionClick={loadOrgs}
      secondaryActionText={messages.common.goBack}
      secondaryActionClick={() => history.back()}
    />
  {:else if orgs.length === 0}
    <div class="empty-state">
      <div class="empty-icon">
        <svg class="w-16 h-16" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5">
          <path stroke-linecap="round" stroke-linejoin="round" d="M18 18.72a9.094 9.094 0 003.741-.479 3 3 0 00-4.682-2.72m.94 3.198l.001.031c0 .225-.012.447-.037.666A11.944 11.944 0 0112 21c-2.17 0-4.207-.576-5.963-1.584A6.062 6.062 0 016 18.719m12 0a5.971 5.971 0 00-.941-3.197m0 0A5.995 5.995 0 0012 12.75a5.995 5.995 0 00-5.058 2.772m0 0a3 3 0 00-4.681 2.72 8.986 8.986 0 003.74.477m.94-3.197a5.971 5.971 0 00-.94 3.197M15 6.75a3 3 0 11-6 0 3 3 0 016 0zm6 3a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0zm-13.5 0a2.25 2.25 0 11-4.5 0 2.25 2.25 0 014.5 0z" />
        </svg>
      </div>
      <h3>{copy.organizations.emptyTitle}</h3>
      <p>{copy.organizations.emptyDescription}</p>
      <Button variant="cute" aria-haspopup="dialog" onclick={dialogTrigger(openCreateDialog)} disabled={!ready}>
        {copy.organizations.createOrganization}
      </Button>
    </div>
  {:else}
    <div class="orgs-list">
      {#each orgs as org (org.id)}
        <a href={i18n.href(`/org/${org.slug}`)} class="org-card">
          <Avatar
            src={org.avatarUrl}
            alt={org.displayName || org.name}
            fallback={org.displayName || org.name}
            size="md"
          />
          <div class="org-info">
            <div class="org-header">
              <h3 class="org-name">{org.displayName || org.name}</h3>
              {#if org.verified}
                <span class="verified-badge">
                  <svg class="w-4 h-4" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"/>
                  </svg>
                  {ui.badges.verified}
                </span>
              {/if}
            </div>
            <p class="org-slug">@{org.slug}</p>
            <div class="org-badges">
              <span class="org-role">{getRoleLabel(org.role)}</span>
              <span class="org-role" class:private-org={org.visibility === 'private'}>
                <span class="full-label">{org.visibility === 'private' ? copy.organizations.privateOrganization : copy.organizations.publicOrganization}</span>
                <span class="short-label">{org.visibility === 'private' ? ui.visibility.private : ui.visibility.public}</span>
              </span>
            </div>
          </div>
          <svg class="chevron" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
            <path stroke-linecap="round" stroke-linejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </a>
      {/each}
    </div>
  {/if}
</div>

<!-- Create Organization Dialog -->
{#if showCreateDialog}
  <Modal titleId="create-org-title" onClose={() => showCreateDialog = false} busy={creating}>
    <form class="create-form" method="post" novalidate onsubmit={event => { event.preventDefault(); void createOrg(); }}>
      <div class="create-fields">
        <h2 id="create-org-title">{copy.organizations.dialogTitle}</h2>
        <div class="form-group">
          <label for="org-name">{copy.organizations.organizationName}</label>
          <input
            id="org-name" type="text" required maxlength="100" autocomplete="organization"
            value={newOrgName} oninput={handleNameChange}
            aria-invalid={nameMissing} aria-describedby={nameMissing ? 'org-name-error' : undefined}
            placeholder={copy.organizations.organizationNamePlaceholder} disabled={creating}
          />
          {#if nameMissing}
            <p class="field-error" id="org-name-error">{copy.organizations.nameMissing}</p>
          {/if}
        </div>
        <fieldset class="audience" disabled={creating} aria-describedby="audience-help">
          <legend>{copy.organizations.visibility}</legend>
          <p id="audience-help">{copy.organizations.visibilityFixed}</p>
          <div class="choices">
            {#each ['private', 'public'] as type}
              <label class:selected={visibility === type}>
                <input id="org-{type}" type="radio" name="visibility" required value={type} bind:group={visibility}
                  aria-describedby={needsAudience ? 'audience-error' : undefined}
                  onchange={() => { createError = null; addressConflict = false; }} />
                <span>
                  <strong>{type === 'private' ? copy.organizations.privateOrganization : copy.organizations.publicOrganization}</strong>
                  <small>{type === 'private' ? copy.organizations.privateChoice : copy.organizations.publicChoice}</small>
                </span>
              </label>
            {/each}
          </div>
          {#if needsAudience}
            <p class="field-error" role="alert" id="audience-error">{copy.organizations.chooseVisibility}</p>
          {/if}
        </fieldset>
        {#if visibility === 'public'}
          <div class="form-group">
            <label for="org-slug">{copy.organizations.urlSlug}</label>
            <div class="slug-input" class:invalid={slugError}>
              <span class="slug-prefix">skills.cat/org/</span>
              <input
                id="org-slug" type="text" required minlength="2" maxlength="39"
                autocapitalize="none" spellcheck="false" autocomplete="off"
                aria-describedby="slug-hint" aria-invalid={slugError} onblur={() => checkedSlug = true}
                bind:value={newOrgSlug} oninput={() => { slugEdited = true; createError = null; addressConflict = false; }}
                placeholder={copy.organizations.urlSlugPlaceholder} disabled={creating}
              />
            </div>
            <p id="slug-hint" class:field-error={slugError} aria-live="polite">
              {addressConflict ? copy.organizations.addressTaken : copy.organizations.slugHint}
            </p>
          </div>
        {/if}
        {#if createError}
          <div class="form-error" id="create-error" role="alert" tabindex="-1">{createError}</div>
        {/if}
      </div>
      <div class="dialog-actions">
        <Button variant="ghost" type="button" onclick={() => showCreateDialog = false} disabled={creating}>
          {messages.common.cancel}
        </Button>
        <Button variant="cute" type="submit" disabled={creating}>
          {creating ? messages.common.creating : messages.common.create}
        </Button>
      </div>
    </form>
  </Modal>
{/if}

<style>
  .short-label { display: none; }

  .orgs-page {
    max-width: 800px;
  }

  .page-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 1rem;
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

  .loading-state,
  .empty-state {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 4rem 2rem;
    text-align: center;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .loading-spinner {
    width: 2rem;
    height: 2rem;
    border: 3px solid var(--border);
    border-top-color: var(--primary);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    margin-bottom: 1rem;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  .empty-icon {
    color: var(--muted-foreground);
    opacity: 0.5;
    margin-bottom: 1rem;
  }

  .empty-state h3 {
    font-size: 1.25rem;
    font-weight: 600;
    margin-bottom: 0.5rem;
  }

  .empty-state p {
    color: var(--muted-foreground);
    margin-bottom: 1.5rem;
  }

  .member-id {
    margin-block: -0.5rem 1.25rem;
    font-size: 0.875rem;
    line-height: 1.55;
  }
  .member-id summary {
    cursor: pointer;
    font-weight: 600;
    color: var(--primary-text);
    padding-block: 0.7rem;
    min-height: 2.75rem;
    width: fit-content;
  }
  .member-id p { color: var(--muted-foreground); }
  .member-id-value {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin: 0.625rem 0;
  }
  .member-id-value :global(button) { min-height: 2.75rem; }
  .member-id-value code {
    padding: 0.5rem;
    border-radius: var(--radius-md);
    background: var(--muted);
    overflow-wrap: anywhere;
    user-select: all;
  }

  .orgs-list {
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
  }

  .org-card {
    display: flex;
    align-items: center;
    gap: 1rem;
    padding: 1.25rem;
    background: var(--card);
    border: 2px solid var(--border);
    border-radius: var(--radius-lg);
    text-decoration: none;
    color: inherit;
    box-shadow: 0 4px 0 0 var(--border);
    transition: all 0.15s ease;
  }

  .org-card:hover {
    border-color: var(--primary);
    box-shadow: 0 6px 0 0 var(--primary);
    transform: translateY(-2px);
  }

  .org-card:active {
    box-shadow: 0 1px 0 0 var(--primary);
    transform: translateY(3px);
  }

  .org-info {
    flex: 1;
    min-width: 0;
  }

  .org-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.125rem;
  }

  .org-name {
    font-size: 1rem;
    font-weight: 600;
    color: var(--foreground);
  }

  .verified-badge {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.75rem;
    color: var(--primary-text);
  }

  .org-slug {
    font-size: 0.8125rem;
    color: var(--muted-foreground);
    margin-bottom: 0.25rem;
  }

  .org-role {
    font-size: 0.75rem;
    font-weight: 500;
    color: var(--foreground);
    background: var(--muted);
    padding: 0.125rem 0.5rem;
    border-radius: var(--radius-full);
  }

  .chevron {
    width: 1.25rem;
    height: 1.25rem;
    color: var(--muted-foreground);
    flex-shrink: 0;
  }

  .org-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }

  .org-name, .org-slug {
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .private-org, .choices .selected {
    background: var(--primary-subtle);
    color: var(--foreground);
  }

  #create-org-title {
    font-weight: 700;
    font-size: 1.25rem;
    line-height: 1.35;
    margin: 0 0 1.25rem;
  }

  .audience {
    border: 0;
    min-width: 0;
    padding: 0;
    margin: 0 0 1rem;
  }

  .audience legend {
    font-weight: 500;
    font-size: 0.875rem;
    margin-bottom: 0.5rem;
  }

  .choices {
    display: grid;
    gap: 0.5rem;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr));
  }

  .choices label {
    display: flex;
    align-items: flex-start;
    gap: 0.625rem;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    cursor: pointer;
    font-size: 0.9375rem;
  }

  .choices label.selected {
    border-color: var(--primary-text);
    box-shadow: inset 0 0 0 1px var(--primary-text);
  }

  .choices small {
    display: block;
    margin-top: 0.125rem;
    font-size: 0.8125rem;
    line-height: 1.4;
    color: var(--muted-foreground);
  }

  .choices input { accent-color: var(--primary-text); margin-top: 0.25rem; }
  .choices label:focus-within, .slug-input:focus-within {
    outline: 2px solid var(--foreground);
    outline-offset: 2px;
  }

  #audience-help, #slug-hint {
    font-size: 0.8125rem;
    line-height: 1.4;
    color: var(--muted-foreground);
  }

  #audience-help { margin: 0 0 0.625rem; }
  #slug-hint { margin-top: 0.5rem; }
  .field-error, #slug-hint.field-error {
    color: var(--destructive-text);
    font-size: 0.875rem;
    margin: 0.375rem 0 0;
  }

  .form-group input[aria-invalid="true"], .slug-input.invalid { border-color: var(--destructive-text); }

  .form-group {
    margin-bottom: 1rem;
  }

  .form-group label {
    display: block;
    font-size: 0.875rem;
    font-weight: 500;
    margin-bottom: 0.5rem;
  }

  .form-group input {
    min-width: 0;
    width: 100%;
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--background);
    color: var(--foreground);
    font-size: 1rem;
  }

  .form-group input:focus {
    outline: 2px solid var(--foreground);
    outline-offset: 2px;
  }

  .slug-input {
    display: flex;
    align-items: center;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--background);
    overflow: hidden;
  }

  .slug-prefix {
    padding: 0.75rem;
    background: var(--muted);
    color: var(--muted-foreground);
    font-size: 0.875rem;
    white-space: nowrap;
  }

  .slug-input input:focus { outline: none; }

  .slug-input input {
    border: none;
    border-radius: 0;
    padding-left: 0.5rem;
  }

  /* Reserve space for the actions. Sticky overlays can hide a focused field
     when a short viewport scrolls the native dialog in WebKit. */
  .create-form {
    margin-inline: -0.375rem;
    display: flex;
    flex-direction: column;
    max-height: calc(100dvh - 2rem - 2 * var(--modal-padding) - 4px);
  }

  .create-fields {
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    margin-block: -0.375rem;
    padding: 0.375rem;
    scroll-padding-block: 0.375rem;
  }

  .dialog-actions {
    display: flex;
    flex-wrap: wrap;
    flex-shrink: 0;
    justify-content: flex-end;
    gap: 0.75rem;
    padding: 0.75rem 0.375rem 0;
  }

  .form-group input { scroll-margin-block: 2.25rem 3rem; }

  @media (max-height: 30rem) {
    .create-form { max-height: none; }
    .create-fields { overflow-y: visible; }
  }

  .form-error {
    padding: 0.75rem 1rem;
    margin-bottom: 1rem;
    background: rgba(239, 68, 68, 0.1);
    border: 1px solid rgba(239, 68, 68, 0.3);
    border-radius: var(--radius-md);
    color: var(--destructive-text);
    font-size: 0.875rem;
  }

  @media (max-width: 640px) {
    .page-header {
      flex-wrap: wrap;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 0.25rem;
    }

    .page-header > div { min-width: 0; overflow-wrap: anywhere; }
    .page-header :global(button) { min-height: 2.75rem; padding-inline: 0.875rem; }
    .description, .full-label, .empty-state :global(button) { display: none; }
    .short-label { display: inline; }
    .member-id { margin-block: 0 0.875rem; }

    h1 {
      font-size: 1.375rem;
    }

    .org-card {
      position: relative;
      padding: 0.875rem;
      gap: 0.75rem;
    }

    .org-header { padding-inline-end: 1.5rem; }
    .chevron { position: absolute; inset-inline-end: 0.75rem; top: 1rem; }

    .org-card :global(.avatar-container) {
      max-width: 2.5rem;
      max-height: 2.5rem;
    }

    .slug-prefix {
      font-size: 0.75rem;
      padding: 0.75rem 0.5rem;
    }
  }
</style>
