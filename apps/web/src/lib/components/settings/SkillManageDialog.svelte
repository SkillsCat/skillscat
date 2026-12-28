<script lang="ts">
  import { onMount, tick, untrack } from 'svelte';
  import Modal from '$lib/components/ui/Modal.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import { getUiCopy } from '$lib/i18n/ui';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import type { SettingsSkill } from '$lib/types';

  type Visibility = SettingsSkill['visibility'];
  interface SharePermission {
    id: string;
    granteeType: 'user' | 'email';
    granteeId: string;
    permission: 'read' | 'write';
    expiresAt: number | null;
  }

  interface Props {
    skill: SettingsSkill;
    organization: boolean;
    onClose: () => void;
    onVisibilityChanged: () => void | Promise<void>;
  }

  let { skill, organization, onClose, onVisibilityChanged }: Props = $props();
  const i18n = useI18n();
  const copy = $derived(getSettingsCopy(i18n.locale()).skillManage);
  const visibility = $derived(getUiCopy(i18n.locale()).visibility);
  const retry = $derived(getSettingsCopy(i18n.locale()).skillsList.retry);
  const id = $props.id();
  const options: Visibility[] = ['private', 'unlisted', 'public'];
  const expiryOptions = $derived([
    [0, copy.expiresNever], [7, copy.expires7Days], [30, copy.expires30Days],
    [90, copy.expires90Days], [365, copy.expires365Days],
  ] as const);

  // The parent keys this instance by skill ID. A previous dialog's requests
  // must never update another skill's list or reuse a recipient's form input.
  const controller = new AbortController();
  const base = $derived(`/api/skills/${encodeURIComponent(skill.id)}`);
  let current = $state<Visibility>(untrack(() => skill.visibility));
  let selected = $state<Visibility>(untrack(() => skill.visibility));
  let repoUrl = $state('');
  const needsRepository = $derived(selected === 'public' && selected !== current
    && !organization && skill.sourceType === 'upload');
  let pending = $state<'visibility' | 'grant' | 'revoke' | null>(null);
  let visibilityError = $state('');
  let visibilityStatus = $state('');
  let shares = $state<SharePermission[]>([]);
  let loading = $state(true);
  let loadFailed = $state(false);
  let email = $state('');
  let emailField = $state<HTMLInputElement>();
  let permission = $state<'read' | 'write'>('read');
  let days = $state(0);
  let shareError = $state('');
  let shareStatus = $state('');
  let shareTitle: HTMLHeadingElement;

  onMount(() => {
    void loadShares();
    return () => controller.abort();
  });

  function expiry(timestamp: number | null): string {
    if (timestamp === null) return copy.expiresNever;
    const date = i18n.formatDate(timestamp, { dateStyle: 'medium', timeStyle: 'short' });
    return Date.now() >= timestamp ? `${copy.expired} · ${date}` : i18n.t(copy.expiresOn, { date });
  }

  async function send(path: string, method: string, body?: object) {
    return fetch(`${base}/${path}`, {
      method,
      cache: 'no-store',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  }

  async function failure(response: Response, fallback: string) {
    if (response.status >= 500) return fallback;
    const data = await response.json().catch(() => null) as { message?: unknown } | null;
    return typeof data?.message === 'string' && data.message ? data.message : fallback;
  }

  async function loadShares() {
    loading = true;
    loadFailed = false;
    try {
      const response = await send('share', 'GET');
      if (!response.ok) throw new Error();
      const data = await response.json() as { permissions: SharePermission[] };
      if (!Array.isArray(data.permissions)) throw new Error();
      shares = data.permissions;
    } catch {
      loadFailed = true;
    } finally {
      loading = false;
    }
  }

  async function saveVisibility(event: SubmitEvent) {
    event.preventDefault();
    if (pending || current === selected) return;
    pending = 'visibility';
    visibilityError = visibilityStatus = '';
    try {
      const response = await send('visibility', 'PUT', {
        visibility: selected,
        ...(needsRepository ? { repoUrl: repoUrl.trim() } : {}),
      });
      if (!response.ok) {
        visibilityError = await failure(response, copy.visibilityUpdateFailed);
        return;
      }
      if (controller.signal.aborted) return;
      current = selected;
      repoUrl = '';
      visibilityStatus = copy.saved;
      await onVisibilityChanged();
    } catch {
      visibilityError = current === selected ? copy.refreshFailed : copy.visibilityUpdateFailed;
    } finally {
      pending = null;
    }
  }

  async function grant(event: SubmitEvent) {
    event.preventDefault();
    if (pending || loading || loadFailed || current === 'public') return;
    pending = 'grant';
    shareError = shareStatus = '';
    const address = email.trim().toLowerCase();
    try {
      const response = await send('share', 'POST', {
        email: address, permission, ...(days ? { expiresInDays: days } : {}),
      });
      if (!response.ok) {
        shareError = await failure(response, copy.addShareFailed);
        return;
      }
      shareStatus = i18n.t(copy.granted, { id: address });
      email = '';
      permission = 'read';
      days = 0;
      await loadShares();
    } catch {
      shareError = copy.addShareFailed;
    } finally {
      pending = null;
      await tick();
      if (!controller.signal.aborted) emailField?.focus();
    }
  }

  async function revoke(share: SharePermission) {
    if (pending || loading) return;
    pending = 'revoke';
    shareError = shareStatus = '';
    try {
      const response = await send('share', 'DELETE', share.granteeType === 'user'
        ? { userId: share.granteeId } : { email: share.granteeId });
      if (!response.ok && response.status !== 404) {
        shareError = await failure(response, copy.revokeFailed);
        return;
      }
      shares = shares.filter(row => row.id !== share.id);
      shareStatus = i18n.t(copy.revoked, { id: share.granteeId });
      if (response.status === 404) await loadShares();
    } catch {
      shareError = copy.revokeFailed;
    } finally {
      pending = null;
      if (!controller.signal.aborted) shareTitle.focus();
    }
  }
</script>

<Modal titleId={id} {onClose} busy={!!pending}>
  <header>
    <div>
      <h1 {id}>{copy.dialogTitle}</h1>
      <p>{skill.name}</p>
    </div>
    <form method="dialog">
      <Button variant="ghost" type="submit" disabled={!!pending}>{copy.close}</Button>
    </form>
  </header>

  {#if skill.privateOrganization}
    <p class="hint">{getSettingsCopy(i18n.locale()).organizations.privateSkillsOnly}</p>
  {:else}
    <form method="post" action="{base}/visibility" onsubmit={saveVisibility}>
      <fieldset disabled={!!pending}>
        <legend>{copy.visibilityTitle}</legend>
        <div class="visibility-options">
          {#each options as option (option)}
            <label class:selected={option === selected}>
              <input
                type="radio"
                name="visibility"
                value={option}
                bind:group={selected}
                onchange={() => { visibilityError = visibilityStatus = ''; }}
              />
              {visibility[option]}
            </label>
          {/each}
        </div>
        <p class="hint">{selected === 'public' ? copy.publicHint
          : selected === 'unlisted' ? copy.unlistedHint : copy.privateHint}</p>
        {#if needsRepository}
          <label for="{id}-repo">{copy.repoUrlLabel}</label>
          <input id="{id}-repo" name="repoUrl" type="url" inputmode="url" autocomplete="url" required
            autocapitalize="none" spellcheck="false" bind:value={repoUrl} placeholder={copy.repoUrlPlaceholder}
            aria-describedby="{id}-repo-hint" />
          <p class="hint" id="{id}-repo-hint">{copy.repoUrlRequired}</p>
        {/if}
        {#if current !== selected}
          <Button variant="cute" type="submit" disabled={!!pending}>
            {pending === 'visibility' ? copy.visibilityUpdating : copy.saveVisibility}
          </Button>
        {/if}
      </fieldset>
      <p role="status">{visibilityStatus}</p>
      {#if visibilityError}<p role="alert">{visibilityError}</p>{/if}
    </form>
  {/if}

  <section>
    <h2 tabindex="-1" bind:this={shareTitle}>{copy.shareTitle}</h2>
    <p class="hint">{current === 'public' ? copy.sharePublicHint : copy.verifiedHint}</p>
    {#if current !== 'public'}
      <form method="post" action="{base}/share" onsubmit={grant}>
        <fieldset class="share-fields" disabled={!!pending || loading || loadFailed}>
          <div class="recipient">
            <label for="{id}-email">{copy.emailLabel}</label>
            <input
              id="{id}-email" name="email" type="email" inputmode="email" autocomplete="section-recipient email"
              autocapitalize="none" autocorrect="off" spellcheck="false" maxlength="254"
              bind:this={emailField} bind:value={email} placeholder={copy.shareEmailPlaceholder} required
            />
          </div>
          <div>
            <label for="{id}-permission">{copy.permissionLabel}</label>
            <select id="{id}-permission" name="permission" bind:value={permission}>
              <option value="read">{copy.permissionRead}</option>
              <option value="write">{copy.permissionWrite}</option>
            </select>
          </div>
          <div>
            <label for="{id}-expiry">{copy.expirationLabel}</label>
            <select id="{id}-expiry" name="expiresInDays" bind:value={days}>
              {#each expiryOptions as [value, label] (value)}
                <option {value}>{label}</option>
              {/each}
            </select>
          </div>
          <Button type="submit" variant="cute" disabled={!!pending || loading || loadFailed}>
            {pending === 'grant' ? copy.addingShare : copy.addShare}
          </Button>
        </fieldset>
        {#if permission === 'write'}<p class="hint">{copy.writeHint}</p>{/if}
      </form>
    {/if}
    <p role="status">{shareStatus}</p>
    {#if shareError}<p role="alert">{shareError}</p>{/if}
    {#if loading}
      <p class="hint" role="status">{copy.shareLoading}</p>
    {:else if loadFailed}
      <p role="alert">{copy.shareLoadFailed}</p>
      <Button variant="outline" onclick={loadShares} disabled={!!pending}>{retry}</Button>
    {:else if shares.length}
      <ul>
        {#each shares as share (share.id)}
          <li>
            <div>
              <strong>{share.granteeId}</strong>
              <p>{share.permission === 'write' ? copy.permissionWrite : copy.permissionRead} · {expiry(share.expiresAt)}</p>
            </div>
            <button type="button" class="revoke" disabled={!!pending}
              aria-label={i18n.t(copy.revokeShare, { id: share.granteeId })}
              onclick={() => revoke(share)}>{copy.revoke}</button>
          </li>
        {/each}
      </ul>
    {:else if current !== 'public'}
      <p class="hint">{copy.shareEmpty}</p>
    {/if}
  </section>
</Modal>

<style>
  header, li {
    display: flex;
    justify-content: space-between;
    gap: 0.875rem;
    align-items: center;
  }

  header { align-items: flex-start; padding-bottom: 1rem; }
  h1 { font-size: 1.25rem; font-weight: 700; }
  h2, legend { font-weight: 650; font-size: 1rem; }
  section { margin-top: 1rem; border-top: 1px solid var(--border); padding-top: 1rem; }
  p { font-size: 0.875rem; color: var(--muted-foreground); line-height: 1.5; }
  .hint { margin-block: 0.5rem 0.75rem; }
  [role="status"]:not(:empty), [role="alert"] { margin-top: 0.75rem; font-weight: 600; color: var(--foreground); }
  [role="alert"] { color: var(--destructive-text); }
  fieldset { padding: 0; border: 0; min-width: 0; }
  label { display: block; font-size: 0.875rem; font-weight: 600; margin-bottom: 0.3rem; }
  .visibility-options { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-top: 0.5rem; }
  .visibility-options label {
    display: flex;
    flex: 1 1 auto;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    padding: 0.4rem 0.625rem;
    min-height: 2.75rem;
    border-radius: var(--radius-md);
    border: 2px solid var(--border);
    background: var(--background);
    cursor: pointer;
    margin: 0;
  }

  .visibility-options label.selected { border-color: var(--primary); background: var(--primary-subtle); }
  input[type="radio"] { width: 1rem; height: 1rem; accent-color: var(--foreground); }
  .share-fields {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr) auto;
    align-items: end;
    gap: 0.75rem;
    padding-bottom: 0.25rem;
  }
  .recipient { grid-column: 1 / -1; }
  input:not([type="radio"]), select {
    width: 100%;
    min-width: 0;
    min-height: 2.75rem;
    font: inherit;
    font-size: 1rem;
    color: var(--foreground);
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 0.5rem 0.625rem;
  }

  ul { list-style: none; margin-top: 0.875rem; }
  li { border-top: 1px solid var(--border); padding-block: 0.5rem; font-size: 0.875rem; }
  li strong { font-weight: 600; }
  .revoke {
    color: var(--destructive-text);
    font-size: 0.875rem;
    font-weight: 600;
    flex-shrink: 0;
    min-width: 2.75rem;
    cursor: pointer;
  }

  @container (max-width: 25rem) {
    .share-fields { grid-template-columns: minmax(0, 1fr) minmax(0, 1.3fr); }
    .share-fields :global(button) { grid-column: 1 / -1; }
    .visibility-options { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .visibility-options label { flex-direction: column; gap: 0.25rem; padding-inline: 0.25rem; }
  }

  @container (max-width: 18rem) {
    .share-fields { grid-template-columns: 1fr; }
  }
</style>
