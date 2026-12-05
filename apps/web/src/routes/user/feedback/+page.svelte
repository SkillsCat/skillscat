<script lang="ts">
  import { enhance } from '$app/forms';
  import { tick } from 'svelte';
  import type { PageProps } from './$types';
  import { useI18n } from '$lib/i18n/runtime';
  import { rightsCopy } from '$lib/i18n/rights';
  import { supportCopy } from '$lib/i18n/support';
  import SettingsSection from '$lib/components/settings/SettingsSection.svelte';
  import Input from '$lib/components/ui/Input.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import SupportVerification from '$lib/components/support/SupportVerification.svelte';

  let { data, form }: PageProps = $props();
  const i18n = useI18n();
  const rights = $derived(rightsCopy[i18n.locale()]);
  const copy = $derived(supportCopy[i18n.locale()]);
  let sending = $state(false);
  let verificationAttempt = $state(0);
  let networkError = $state(false);
  let dismissedTicket = $state<number | null>(null);
  let subject = $state('');
  let content = $state('');
  let resultMessage: HTMLParagraphElement | undefined = $state();

  const submittedTicketNumber = $derived(
    form && 'ticketNumber' in form && form.ticketNumber && form.ticketNumber !== dismissedTicket
      ? form.ticketNumber
      : null
  );

  $effect(() => {
    if (form && 'values' in form && form.values) {
      if (!subject && form.values.subject) subject = form.values.subject;
      if (!content && form.values.content) content = form.values.content;
    }
  });

  function startNewRequest() {
    dismissedTicket = submittedTicketNumber;
    subject = '';
    content = '';
    networkError = false;
    verificationAttempt += 1;
  }
</script>

<svelte:head>
  <title>{copy.tab} · SkillsCat</title>
</svelte:head>

<div class="feedback-page">
  <header class="page-header">
    <h1>{copy.tab}</h1>
    <p class="page-description">{copy.intro}</p>
  </header>

  <SettingsSection title={copy.title}>
    {#if submittedTicketNumber}
      <div class="success-block">
        <p class="result success" role="status" tabindex="-1" bind:this={resultMessage}>{copy.success} #{submittedTicketNumber}</p>
        {#if data.supportEnabled}
          <Button variant="cute-secondary" size="sm" type="button" onclick={startNewRequest}>{copy.sendAnother}</Button>
        {/if}
      </div>
    {:else if data.supportEnabled}
      <form method="POST" action="?/submit" aria-label={copy.title} aria-busy={sending}
        use:enhance={({ cancel }) => {
          if (sending) { cancel(); return; }
          sending = true;
          networkError = false;
          return async ({ result, update }) => {
            try {
              if (result.type === 'error') {
                networkError = true;
              } else {
                if (result.type === 'success') {
                  dismissedTicket = null;
                  subject = '';
                  content = '';
                }
                await update({ reset: false });
              }
              verificationAttempt += 1;
              await tick();
              resultMessage?.focus();
            } finally {
              sending = false;
            }
          };
        }}>
        <p id="support-help" class="hint">{copy.required}</p>
        <Input id="support-subject" name="subject" label={copy.subject} variant="cute"
          required maxlength={500} aria-describedby="support-help"
          bind:value={subject} />
        <div class="field">
          <label for="support-content">{copy.content}</label>
          <div class="textarea-wrapper">
            <textarea id="support-content" name="content" required maxlength="10000" rows="7"
              aria-describedby="support-help" bind:value={content}></textarea>
          </div>
        </div>
        <p class="hint">{copy.notice}</p>
        {#if data.turnstileSiteKey}
          {#key verificationAttempt}
            <SupportVerification siteKey={data.turnstileSiteKey} errorMessage={copy.captchaFailed} />
          {/key}
        {/if}
        {#if networkError}
          <p class="result error" role="alert" tabindex="-1" bind:this={resultMessage}>{copy.uncertain}</p>
        {:else if form && 'supportError' in form && form.supportError}
          <p class="result error" role="alert" tabindex="-1" bind:this={resultMessage}>{copy[form.supportError]}</p>
        {/if}
        <div class="form-actions">
          <Button variant="cute" type="submit" size="sm" disabled={sending}>{sending ? copy.sending : copy.submit}</Button>
        </div>
      </form>
    {:else}
      <p class="hint" role="status">{copy.unavailable}</p>
    {/if}

    {#if data.portalEnabled}
      <div class="portal">
        <form method="POST" action="?/portal" data-sveltekit-reload aria-label={copy.portal}>
          <Button variant="cute-secondary" size="sm" type="submit">{copy.portal}</Button>
        </form>
        <p class="hint">{rights.portalNotice}</p>
      </div>
    {/if}
    {#if form && 'portalError' in form && form.portalError}
      <p class="result error" role="alert">{'portalAuthRequired' in form && form.portalAuthRequired ? copy.signIn : rights.unavailable}</p>
    {/if}
  </SettingsSection>

  <details class="rights">
    <summary>{rights.title}</summary>
    <p>{rights.instructions}</p>
    <p>{rights.cacheNotice}</p>
    <a href={i18n.href('/user/skills')}>{rights.manage}</a>
  </details>
  <p class="hint">
    {rights.publicNote}
    <a href="https://github.com/SkillsCat/skillscat/issues/new" target="_blank" rel="noopener noreferrer">{rights.issue}</a>
  </p>
</div>

<style>
  .feedback-page { max-width: 800px; }
  .page-header { margin-bottom: 2rem; }
  h1 { font-size: 1.75rem; font-weight: 700; margin-bottom: .25rem; color: var(--foreground); }
  .page-description { color: var(--muted-foreground); font-size: .9375rem; }
  .hint, .rights { color: var(--muted-foreground); font-size: .875rem; line-height: 1.6; }
  .success-block { display: grid; justify-items: start; gap: 1rem; }
  form { display: grid; gap: 1.25rem; min-width: 0; }
  label { display: block; font-size: .9375rem; font-weight: 600; color: var(--fg-muted); margin-bottom: .5rem; }
  .textarea-wrapper {
    --input-shadow-color: oklch(75% 0.02 85);
    box-shadow: 0 3px 0 0 var(--input-shadow-color);
    border-radius: var(--radius-xl);
    transition: transform .15s ease, box-shadow .15s ease;
  }
  :global(.dark) .textarea-wrapper { --input-shadow-color: oklch(25% 0.02 85); }
  .textarea-wrapper:focus-within { box-shadow: 0 1px 0 0 var(--input-shadow-color); transform: translateY(2px); }
  textarea {
    display: block; width: 100%; min-width: 0; min-height: 10rem; resize: vertical;
    padding: .75rem 1rem; font: inherit; font-size: .9375rem; line-height: 1.6;
    color: var(--foreground); background: var(--card); border: 2px solid var(--border);
    border-radius: var(--radius-xl); outline: none;
    transition: border-color .15s ease, background-color .15s ease;
  }
  textarea:focus { border-color: var(--primary); background: var(--background); }
  textarea:user-invalid { border-color: var(--error); }
  .form-actions { display: flex; flex-wrap: wrap; gap: .75rem; }
  .portal { display: flex; align-items: center; flex-wrap: wrap; gap: .75rem 1rem; margin-top: 1.5rem; padding-top: 1.5rem; border-top: 1px solid var(--border); }
  .portal .hint { flex: 1 1 16rem; }
  .result { padding: .75rem 1rem; border: 1px solid var(--border); border-radius: var(--radius-md); font-size: .875rem; line-height: 1.6; overflow-wrap: anywhere; }
  .success { color: var(--foreground); background: var(--primary-subtle); }
  .error { color: var(--error); background: var(--card); margin-top: .25rem; }
  .rights { margin-block: 1.5rem; }
  summary { cursor: pointer; font-weight: 500; color: var(--foreground); padding-block: .5rem; }
  .rights p { margin-block: .75rem; }
  a { color: var(--primary); text-decoration: underline; text-underline-offset: .2em; }
  summary:focus-visible, a:focus-visible, .result:focus-visible { outline: 2px solid var(--primary); outline-offset: 3px; }
  @media (max-width: 640px) { h1 { font-size: 1.375rem; } }
</style>
