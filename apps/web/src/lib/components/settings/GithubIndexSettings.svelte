<script lang="ts">
  import { untrack } from 'svelte';
  import { enhance } from '$app/forms';
  import { useI18n } from '$lib/i18n/runtime';
  import { rightsCopy } from '$lib/i18n/rights';
  import Button from '$lib/components/ui/Button.svelte';
  import SettingsSection from './SettingsSection.svelte';

  type ClaimOutcome = 'forbidden' | 'invalid' | 'denied' | 'verifyError' | 'linked' | 'noMatches';
  type RefreshOutcome = 'forbidden' | 'invalid' | 'notLinked' | 'rateLimited' | 'unavailable' | 'queued';
  type PreferenceOutcome = 'forbidden' | 'invalidVisibility' | 'saved';

  interface Props {
    indexDefault: 'public' | 'private';
    form?: {
      claim?: ClaimOutcome;
      refresh?: RefreshOutcome;
      preference?: PreferenceOutcome;
      repository?: string;
    } | null;
  }
  let { indexDefault, form }: Props = $props();
  const i18n = useI18n();
  const copy = $derived(rightsCopy[i18n.locale()]);

  let selectedVisibility = $derived(indexDefault);
  let repository = $state(untrack(() => form?.repository ?? ''));
  let pending = $state<'preference' | 'claim' | 'refresh' | null>(null);
  let edited = $state(false);
  let preferenceNetworkError = $state(false);
  let repositoryNetworkError = $state<'verifyError' | 'refreshUnavailable' | null>(null);

  const isPreferenceError = $derived(
    preferenceNetworkError || (form?.preference !== undefined && form.preference !== 'saved')
  );
  const repositoryFeedback = $derived(
    edited || pending ? undefined : repositoryNetworkError ?? form?.claim
      ?? (form?.refresh === 'unavailable' ? 'refreshUnavailable' : form?.refresh)
  );
  const isRepositoryError = $derived(
    repositoryFeedback !== 'linked' && repositoryFeedback !== 'noMatches' && repositoryFeedback !== 'queued'
  );
</script>

<SettingsSection title={copy.indexTitle}>
  <form
    method="POST"
    action="?/indexDefault"
    aria-label={copy.future}
    aria-busy={pending === 'preference'}
    use:enhance={({ cancel }) => {
      if (pending) { cancel(); return; }
      pending = 'preference';
      preferenceNetworkError = false;
      return async ({ result, update }) => {
        try {
          if (result.type === 'error') {
            preferenceNetworkError = true;
          } else {
            await update({ reset: false });
          }
        } finally {
          pending = null;
        }
      };
    }}
  >
    <label for="index-visibility">{copy.future}</label>
    <div class="controls">
      <select id="index-visibility" name="visibility" bind:value={selectedVisibility} disabled={pending !== null}>
        <option value="public">{copy.public}</option>
        <option value="private">{copy.private}</option>
      </select>
      <Button variant="cute-secondary" size="sm" type="submit" disabled={pending !== null}>{copy.save}</Button>
    </div>
    {#if preferenceNetworkError}
      <p class="feedback error" role="alert">{copy.verifyError}</p>
    {:else if form?.preference}
      <p class="feedback" class:error={isPreferenceError} class:success={form.preference === 'saved'} role={isPreferenceError ? 'alert' : 'status'}>
        {copy[form.preference]}
      </p>
    {/if}
  </form>

  <form
    method="POST"
    action="?/claim"
    aria-label={copy.repository}
    aria-busy={pending === 'claim' || pending === 'refresh'}
    use:enhance={({ action, cancel }) => {
      if (pending) { cancel(); return; }
      const refreshing = action.searchParams.has('/refresh');
      pending = refreshing ? 'refresh' : 'claim';
      repositoryNetworkError = null;
      edited = false;
      return async ({ result, update }) => {
        try {
          if (result.type === 'error') {
            repositoryNetworkError = refreshing ? 'refreshUnavailable' : 'verifyError';
          } else {
            // Keep the URL for a follow-up refresh. Only linking changes the list immediately.
            await update({ reset: false, invalidateAll: !refreshing });
          }
        } finally {
          pending = null;
        }
      };
    }}
  >
    <label for="claim-repository">{copy.repository}</label>
    <div class="controls">
      <input
        id="claim-repository"
        name="repository"
        type="url"
        bind:value={repository}
        oninput={() => { edited = true; }}
        aria-describedby="github-repository-help"
        placeholder="https://github.com/owner/repo"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        disabled={pending !== null}
        required
      />
      <div class="actions">
        <Button variant="cute-secondary" size="sm" type="submit" disabled={pending !== null}>{copy.link}</Button>
        <Button
          variant="cute-secondary"
          size="sm"
          type="submit"
          formaction="?/refresh"
          name="refreshAuth"
          value="github"
          aria-describedby="github-refresh-authorization"
          disabled={pending !== null}
        >
          {pending === 'refresh' ? copy.requesting : copy.refresh}
        </Button>
      </div>
    </div>
    <p id="github-refresh-authorization" class="feedback authorization">{copy.refreshAuthorization}</p>
    <p id="github-repository-help" class="feedback">{copy.repositoryHelp}</p>
    {#if repositoryFeedback}
      <p class="feedback" class:error={isRepositoryError} class:success={!isRepositoryError} role={isRepositoryError ? 'alert' : 'status'}>
        {copy[repositoryFeedback]}
      </p>
    {/if}
  </form>

  <a class="support-link" href={i18n.href('/support')}>{copy.title}</a>
</SettingsSection>

<style>
  form { margin-bottom: 1.25rem; }
  label {
    display: block;
    font-size: .875rem;
    font-weight: 600;
    color: var(--fg-muted);
    margin-bottom: .5rem;
  }
  .controls, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: .625rem; }
  select, input {
    font: inherit;
    font-size: .875rem;
    min-height: 36px;
    color: var(--foreground);
    background: var(--background);
    border: 2px solid var(--border);
    border-radius: var(--radius-md);
    padding: .4375rem .75rem;
    transition: border-color .15s ease, box-shadow .15s ease;
  }
  select:focus-visible, input:focus-visible {
    outline: none;
    border-color: var(--primary);
    box-shadow: 0 0 0 3px var(--primary-subtle);
  }
  input:user-invalid { border-color: var(--error); }
  select:disabled, input:disabled { opacity: .6; cursor: not-allowed; }
  input { flex: 1 1 14rem; max-width: 24rem; min-width: 0; }
  .feedback {
    margin-top: .5rem;
    font-size: .875rem;
    line-height: 1.5;
    color: var(--muted-foreground);
  }
  .feedback.authorization, .feedback.success { color: var(--foreground); }
  .feedback.error { color: var(--error); }
  .support-link {
    display: inline-block;
    font-size: .875rem;
    color: var(--primary);
    text-decoration: underline;
    text-underline-offset: .2em;
  }
  .support-link:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: 3px;
  }
</style>
