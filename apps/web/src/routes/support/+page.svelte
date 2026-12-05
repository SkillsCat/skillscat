<script lang="ts">
  import { useI18n } from '$lib/i18n/runtime';
  import { rightsCopy } from '$lib/i18n/rights';
  import { supportCopy } from '$lib/i18n/support';
  import Button from '$lib/components/ui/Button.svelte';
  import SettingsSection from '$lib/components/settings/SettingsSection.svelte';

  const i18n = useI18n();
  const rights = $derived(rightsCopy[i18n.locale()]);
  const copy = $derived(supportCopy[i18n.locale()]);
  let signingIn = $state(false);
  let signInError = $state(false);
  async function signIn() {
    if (signingIn) return;
    signingIn = true;
    signInError = false;
    try {
      const { signIn: authSignIn } = await import('$lib/auth-client');
      await authSignIn.social({ provider: 'github', callbackURL: '/user/feedback' });
    } catch {
      signInError = true;
      signingIn = false;
    }
  }
</script>

<svelte:head>
  <title>{copy.title} · SkillsCat</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<section class="support-page">
  <header>
    <h1>{copy.title}</h1>
    <p>{copy.intro}</p>
  </header>

  <SettingsSection title={copy.tab} description={copy.signIn}>
    <Button variant="cute" size="sm" onclick={signIn} disabled={signingIn}>{i18n.messages().auth.continueWithGithub}</Button>
    {#if signInError}
      <p class="auth-error" role="alert">{copy.unavailable}</p>
    {/if}
  </SettingsSection>

  <details class="rights">
    <summary>{rights.title}</summary>
    <p>{rights.instructions}</p>
    <p>{rights.cacheNotice}</p>
  </details>
  <p class="hint">
    {rights.publicNote}
    <a href="https://github.com/SkillsCat/skillscat/issues/new" target="_blank" rel="noopener noreferrer">{rights.issue}</a>
  </p>
</section>

<style>
  .support-page { max-width: 800px; margin-inline: auto; padding: 2rem 1rem; }
  header { margin-bottom: 2rem; }
  h1 { font-size: 1.75rem; font-weight: 700; margin-bottom: .25rem; }
  p { color: var(--muted-foreground); font-size: .875rem; line-height: 1.6; }
  header p { font-size: .9375rem; }
  .auth-error { color: var(--error); margin-top: .75rem; }
  details { margin-block: 1.5rem; font-size: .875rem; }
  summary { cursor: pointer; font-weight: 500; padding-block: .5rem; }
  details p { margin-block: .75rem; }
  a { color: var(--primary); text-decoration: underline; text-underline-offset: .2em; }
  summary:focus-visible, a:focus-visible { outline: 2px solid var(--primary); outline-offset: 3px; }
  @media (max-width: 640px) { h1 { font-size: 1.375rem; } }
</style>
