<script lang="ts">
  import { enhance } from '$app/forms';
  import { useI18n } from '$lib/i18n/runtime';
  import { rightsCopy } from '$lib/i18n/rights';
  import Button from '$lib/components/ui/Button.svelte';
  import SettingsSection from './SettingsSection.svelte';

  type ClaimOutcome = 'forbidden' | 'invalid' | 'denied' | 'verifyError' | 'linked' | 'noMatches';
  type PreferenceOutcome = 'forbidden' | 'invalidVisibility' | 'saved';

  interface Props {
    indexDefault: 'public' | 'private';
    form?: {
      claim?: ClaimOutcome;
      preference?: PreferenceOutcome;
      repository?: string;
    } | null;
  }
  let { indexDefault, form }: Props = $props();
  const i18n = useI18n();
  const copy = $derived(rightsCopy[i18n.locale()]);

  let selectedVisibility = $state<'public' | 'private'>('public');
  let repository = $state('');
  let savingDefault = $state(false);
  let claiming = $state(false);
  let preferenceNetworkError = $state(false);
  let claimNetworkError = $state(false);

  $effect(() => {
    selectedVisibility = indexDefault;
  });

  $effect(() => {
    if (form?.repository && !repository) {
      repository = form.repository;
    }
  });

  const isPreferenceError = $derived(
    preferenceNetworkError || (form?.preference !== undefined && form.preference !== 'saved')
  );
  const isClaimError = $derived(
    claimNetworkError || (form?.claim !== undefined && form.claim !== 'linked' && form.claim !== 'noMatches')
  );
</script>

<SettingsSection title={copy.indexTitle}>
  <form
    method="POST"
    action="?/indexDefault"
    aria-label={copy.future}
    aria-busy={savingDefault}
    use:enhance={({ cancel }) => {
      if (savingDefault) { cancel(); return; }
      savingDefault = true;
      preferenceNetworkError = false;
      return async ({ result, update }) => {
        try {
          if (result.type === 'error') {
            preferenceNetworkError = true;
          } else {
            await update({ reset: false });
          }
        } finally {
          savingDefault = false;
        }
      };
    }}
  >
    <label for="index-visibility">{copy.future}</label>
    <div class="controls">
      <select id="index-visibility" name="visibility" bind:value={selectedVisibility} disabled={savingDefault}>
        <option value="public">{copy.public}</option>
        <option value="private">{copy.private}</option>
      </select>
      <Button variant="cute-secondary" size="sm" type="submit" disabled={savingDefault}>{copy.save}</Button>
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
    aria-label={copy.claim}
    aria-busy={claiming}
    use:enhance={({ cancel }) => {
      if (claiming) { cancel(); return; }
      claiming = true;
      claimNetworkError = false;
      return async ({ result, update }) => {
        try {
          if (result.type === 'error') {
            claimNetworkError = true;
          } else {
            if (result.type === 'success' && result.data && 'claim' in result.data && result.data.claim === 'linked') {
              repository = '';
            }
            await update({ reset: false });
          }
        } finally {
          claiming = false;
        }
      };
    }}
  >
    <label for="claim-repository">{copy.claim}</label>
    <div class="controls">
      <input
        id="claim-repository"
        name="repository"
        type="url"
        bind:value={repository}
        placeholder="https://github.com/owner/repo"
        autocorrect="off"
        autocapitalize="none"
        spellcheck="false"
        disabled={claiming}
        required
      />
      <Button variant="cute-secondary" size="sm" type="submit" disabled={claiming}>{copy.link}</Button>
    </div>
    {#if claimNetworkError}
      <p class="feedback error" role="alert">{copy.verifyError}</p>
    {:else if form?.claim}
      <p class="feedback" class:error={isClaimError} class:success={form.claim === 'linked'} role={isClaimError ? 'alert' : 'status'}>
        {copy[form.claim]}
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
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: .625rem; }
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
  .feedback.success { color: var(--foreground); }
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
