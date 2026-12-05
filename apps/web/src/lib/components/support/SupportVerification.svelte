<script lang="ts">
  import { onMount } from 'svelte';

  let { siteKey, errorMessage }: { siteKey: string; errorMessage: string } = $props();
  let container: HTMLDivElement;
  let failed = $state(false);
  let token = $state('');

  interface Turnstile {
    render: (element: HTMLElement, options: Record<string, unknown>) => string;
    remove: (id: string) => void;
  }

  onMount(() => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    let widget: string | undefined;
    let disposed = false;
    const currentTheme = () => document.documentElement.classList.contains('dark') ? 'dark' : 'light';
    let theme = currentTheme();
    const api = () => (window as Window & { turnstile?: Turnstile }).turnstile;
    const render = () => {
      if (disposed) return;
      const turnstile = api();
      if (!turnstile) { failed = true; return; }
      try {
        if (widget !== undefined) turnstile.remove(widget);
        token = '';
        widget = turnstile.render(container, {
          sitekey: siteKey, size: 'flexible', theme, 'response-field': false,
          callback: (value: string) => { token = value; failed = false; },
          'expired-callback': () => { token = ''; },
          'error-callback': () => { token = ''; failed = true; },
        });
      } catch { failed = true; }
    };
    // Match the site's explicit theme, including changes while the form is open.
    const observer = new MutationObserver(() => {
      const nextTheme = currentTheme();
      if (theme === nextTheme) return;
      theme = nextTheme;
      if (api()) render();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    if (api()) render();
    else {
      script.onload = render;
      script.onerror = () => { if (!disposed) failed = true; };
      document.head.appendChild(script);
    }
    return () => {
      disposed = true;
      observer.disconnect();
      if (widget !== undefined) api()?.remove(widget);
      script.remove();
    };
  });
</script>

<div class="verification-widget" bind:this={container}></div>
<input type="hidden" name="cf-turnstile-response" value={token} />
{#if failed}<p class="verification-error" role="alert">{errorMessage}</p>{/if}
<noscript><p class="verification-error">{errorMessage}</p></noscript>

<style>
  .verification-widget { min-width: 0; }
  .verification-error {
    margin-top: .5rem;
    font-size: .875rem;
    line-height: 1.5;
    color: var(--error);
  }
</style>
