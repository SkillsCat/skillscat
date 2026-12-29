<script lang="ts">
  import { invalidateAll } from '$app/navigation';
  import { dialogTrigger } from '$lib/components/ui/Modal.svelte';
  import { onMount, tick } from 'svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
  import CopyButton from '$lib/components/ui/CopyButton.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import { formatRelativeTimestamp } from '$lib/i18n/relative';
  import SettingsSection from './SettingsSection.svelte';

  interface Token {
    id: string;
    name: string;
    tokenPrefix: string;
    scopes: string[];
    lastUsedAt: number | null;
    expiresAt: number | null;
    createdAt: number;
  }

  let { initialTokens, organization }: { initialTokens: Token[]; organization?: string } = $props();
  const endpoint = $derived(organization ? `/api/orgs/${organization}/tokens` : '/api/tokens');
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()).tokens);
  const permissions = $derived([
    { id: 'read', label: copy.readScopeLabel, hint: copy.readScopeDescription },
    { id: 'write', label: copy.writeScopeLabel, hint: organization ? copy.writeScopeDescriptionOrg : copy.writeScopeDescriptionUser },
    { id: 'publish', label: copy.publishScopeLabel, hint: copy.publishScopeDescription },
  ]);

  let tokens = $derived(initialTokens);
  let name = $state('');
  let scopes = $state(['read']);
  let expiration = $state(90);
  let requestId: string | undefined;
  let creating = $state(false);
  let createError = $state('');
  let created = $state<{ id: string; token: string } | null>(null);
  let target = $state<Token | null>(null);
  let revoking = $state(false);
  let revokeError = $state('');
  let notice = $state('');
  let refreshFailed = $state(false);
  let loading = $state(false);
  let nameInput = $state<HTMLInputElement>();
  let createdPanel = $state<HTMLDivElement>();
  let list = $state<HTMLDivElement>();
  let now = $state(Date.now());

  onMount(() => {
    const timer = setInterval(() => { now = Date.now(); }, 60_000);
    return () => clearInterval(timer);
  });

  async function requestTokens(url: string, init: RequestInit) {
    const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000), cache: 'no-store' });
    if (organization && [401, 403].includes(response.status)) {
      created = null;
      await invalidateAll();
    }
    return response;
  }

  async function refresh() {
    loading = true;
    try {
      const response = await requestTokens(endpoint, { method: 'GET' });
      if (!response.ok) throw new Error();
      const result = await response.json() as { success?: boolean; tokens?: Token[] };
      if (!result.success || !Array.isArray(result.tokens)) throw new Error();
      tokens = result.tokens;
      refreshFailed = false;
    } catch {
      refreshFailed = true;
    } finally {
      loading = false;
    }
  }

  async function create(event: SubmitEvent) {
    event.preventDefault();
    if (creating || loading || refreshFailed || !name.trim() || !scopes.length) return;
    creating = true;
    createError = notice = '';
    try {
      requestId ??= crypto.randomUUID();
      const response = await requestTokens(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name.trim(), scopes, expiresInDays: expiration || undefined, requestId }),
      });
      if (response.status === 409) {
        requestId = undefined;
        createError = copy.requestConflict;
        await refresh();
        return;
      }
      if (!response.ok) throw new Error();
      const result = await response.json() as { success?: boolean; token?: string; tokenId?: string; metadata?: Token };
      if (!result.success || !result.token || !result.tokenId) throw new Error();
      created = { id: result.tokenId, token: result.token };
      if (result.metadata) tokens = [result.metadata, ...tokens];
      else await refresh();
      requestId = undefined;
      name = '';
      scopes = ['read'];
      expiration = 90;
      await tick();
      createdPanel?.focus();
    } catch {
      createError = copy.failedToCreate;
    } finally {
      creating = false;
    }
  }

  async function done() {
    created = null;
    await tick();
    nameInput?.focus();
  }

  async function revoke() {
    if (revoking || !target) return;
    revoking = true;
    revokeError = notice = '';
    const { id } = target;
    try {
      const response = await requestTokens(`${endpoint}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (response.status !== 404 && (!response.ok || !(await response.json() as { success?: boolean }).success)) throw new Error();
      tokens = tokens.filter((token) => token.id !== id);
      if (created?.id === id) created = null;
      target = null;
      notice = copy.revokedSuccess;
      await tick();
      list?.focus();
    } catch {
      revokeError = copy.failedToRevoke;
    } finally {
      revoking = false;
    }
  }
</script>

<svelte:window onpagehide={() => { created = null; }} />

<div class="tokens-page">
  <header>
    <h1>{copy.title}</h1>
    <p>{organization ? copy.descriptionOrg : copy.descriptionUser}</p>
  </header>
  {#if created}
    <div class="created" tabindex="-1" bind:this={createdPanel}>
      <SettingsSection title={copy.createdTitle} description={copy.createdDescription}>
        <code class="secret" dir="ltr">{created.token}</code>
        <div class="actions">
          <CopyButton text={created.token} showLabel />
          <Button variant="cute" onclick={done}>{messages.common.done}</Button>
        </div>
      </SettingsSection>
    </div>
  {:else}
    <SettingsSection title={organization ? copy.createTitleOrg : copy.createTitleUser}>
      <form method="post" onsubmit={create} aria-busy={creating}>
        <div class="fields">
          <label for="token-name">{copy.nameLabel}
            <input id="token-name" type="text" required maxlength="100" autocomplete="off"
              placeholder={organization ? copy.nameOrgPlaceholder : copy.nameUserPlaceholder}
              bind:value={name} bind:this={nameInput} disabled={creating} />
          </label>
          <label for="token-expiration">{copy.expiration}
            <select id="token-expiration" bind:value={expiration} disabled={creating}>
              <option value={7}>{copy.expiration7Days}</option>
              <option value={30}>{copy.expiration30Days}</option>
              <option value={90}>{copy.expiration90Days}</option>
              <option value={180}>{copy.expiration180Days}</option>
              <option value={365}>{copy.expiration1Year}</option>
              <option value={0}>{copy.neverExpires}</option>
            </select>
          </label>
        </div>
        <fieldset disabled={creating}>
          <legend>{copy.permissions}</legend>
          <div class="permissions">
            {#each permissions as permission (permission.id)}
              <label class="permission" class:chosen={scopes.includes(permission.id)}>
                <input type="checkbox" value={permission.id} bind:group={scopes} />
                <span>{permission.label}<small>{permission.hint}</small></span>
              </label>
            {/each}
          </div>
          {#if scopes.length === 0}<p role="alert">{copy.scopeRequired}</p>{/if}
        </fieldset>
        {#if createError}<p role="alert">{createError}</p>{/if}
        <Button variant="cute" type="submit" disabled={creating || loading || refreshFailed || !name.trim() || !scopes.length}>
          {creating ? messages.common.creating : copy.createAction}
        </Button>
      </form>
    </SettingsSection>
  {/if}

  <div tabindex="-1" bind:this={list}>
    <SettingsSection title={copy.listTitle} description={organization ? copy.listDescriptionOrg : copy.listDescriptionUser}>
      {#if notice}<p role="status">{notice}</p>{/if}
      {#if refreshFailed}
        <div class="actions">
          <p role="alert">{copy.failedToLoad}</p>
          <Button variant="outline" onclick={refresh} disabled={loading}>{messages.common.tryAgain}</Button>
        </div>
      {:else if tokens.length === 0}
        <strong>{copy.emptyTitle}</strong>
        <p>{copy.emptyDescription}</p>
      {:else}
        <ul>
          {#each tokens as token (token.id)}
            {@const expired = token.expiresAt !== null && token.expiresAt <= now}
            <li>
              <div class="row">
                <strong>{token.name}</strong>
                <code dir="ltr">{token.tokenPrefix}…</code>
              </div>
              <div class="row">
                {#each token.scopes as scope}
                  <span class="badge">{permissions.find((item) => item.id === scope)?.label ?? scope}</span>
                {:else}
                  <span class="expired">{copy.invalidScopes}</span>
                {/each}
              </div>
              <div class="row details">
                <span>{i18n.t(copy.created, { time: formatRelativeTimestamp(i18n, messages, token.createdAt) })}</span>
                <span>{i18n.t(copy.lastUsed, {
                  time: token.lastUsedAt ? formatRelativeTimestamp(i18n, messages, token.lastUsedAt) : messages.common.never
                })}</span>
              </div>
              <div class="row controls">
                <span class:expired>
                  {#if token.expiresAt === null}
                    {copy.neverExpires}
                  {:else if expired}
                    {messages.common.expired}
                  {:else}
                    {i18n.t(copy.expiresOn, { date: i18n.formatDate(token.expiresAt, { dateStyle: 'medium' }) })}
                  {/if}
                </span>
                <Button variant="outline" size="sm" aria-label={`${copy.revokeTitle} · ${token.name}`}
                  aria-haspopup="dialog" onclick={dialogTrigger(() => { target = token; revokeError = ''; })} disabled={creating || revoking}>
                  {copy.revokeTitle}
                </Button>
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </SettingsSection>
  </div>
</div>

<ConfirmDialog
  open={!!target}
  title={copy.revokeTitle}
  description={target ? i18n.t(copy.revokeDescription, { name: target.name }) : ''}
  confirmText={copy.revokeTitle}
  onConfirm={revoke}
  onCancel={() => { target = null; }}
  loading={revoking}
  error={revokeError}
/>

<style>
  .tokens-page {
    max-width: 800px;
    overflow-wrap: anywhere;
  }

  header { margin-bottom: 1.5rem; }
  h1 { font-size: clamp(1.5rem, 4vw, 1.75rem); margin-bottom: 0.25rem; }
  p, small, .details { color: var(--muted-foreground); }
  p { font-size: 0.9375rem; margin: 0; }
  [role="alert"], .expired { color: var(--destructive-text); }
  [role="status"] { color: var(--primary-text); margin-bottom: 0.75rem; }

  form, fieldset, ul { display: grid; min-width: 0; margin: 0; padding: 0; border: 0; }
  form { gap: 1.125rem; grid-template-columns: minmax(0, 1fr); }
  form > :global(button) { justify-self: start; }
  .fields, .permissions {
    display: grid;
    gap: 0.75rem;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 11.5rem), 1fr));
  }

  label, legend { font-size: 0.9375rem; font-weight: 600; }
  legend { margin-bottom: 0.5rem; }
  input[type="text"], select, .permission, .secret {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    width: 100%;
    min-width: 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.75rem;
    background: var(--background);
    color: var(--foreground);
  }

  input[type="text"], select { margin-top: 0.375rem; min-height: 2.875rem; font: inherit; font-size: 1rem; font-weight: 400; }
  input::placeholder { color: var(--muted-foreground); opacity: 1; }
  :focus-visible { outline: 2px solid var(--primary-text); outline-offset: 3px; }
  select, .permission, input[type="checkbox"] { cursor: pointer; }
  .permission { align-items: start; }
  .chosen { border-color: var(--primary-text); background: var(--primary-subtle); }
  input[type="checkbox"] { accent-color: var(--primary-text); width: 1.125rem; height: 1.125rem; flex: none; margin-top: 0.125rem; }
  fieldset p { margin-top: 0.5rem; }
  small { display: block; margin-top: 0.125rem; font-size: 0.8125rem; font-weight: 400; }

  .created { border-radius: var(--radius-lg); }
  .secret { display: block; font-size: 0.9375rem; user-select: all; margin-bottom: 1rem; }
  .row, .actions { display: flex; align-items: center; flex-wrap: wrap; gap: 0.5rem; }
  .actions { gap: 0.875rem; }
  ul { list-style: none; grid-template-columns: minmax(0, 1fr); }
  li + li { margin-top: 1rem; border-top: 1px solid var(--border); padding-top: 1rem; }
  .row + .row { margin-top: 0.625rem; }
  .row code, .details, .controls { font-size: 0.875rem; }
  .badge {
    padding: 0.125rem 0.5rem;
    color: var(--primary-text);
    background: var(--primary-subtle);
    font-size: 0.8125rem;
    font-weight: 600;
    border-radius: var(--radius-md);
  }

  .controls { justify-content: space-between; }
  .controls :global(button) { color: var(--destructive-text); }
  @media (max-width: 640px) {
    header { margin-bottom: 1rem; }
    h1 { font-size: 1.375rem; font-weight: 700; }
    header > p { display: none; }
  }

  @media (max-width: 480px) {
    form > :global(button) { justify-self: stretch; }
    .controls :global(button) { min-height: 2.75rem; }
  }
</style>
