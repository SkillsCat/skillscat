<script lang="ts">
  import { tick } from 'svelte';
  import type { PageProps } from './$types';
  import { signIn } from '$lib/auth-client';
  import { getAuthSession, resolveSessionUser } from '$lib/auth-session';
  import { notifyCli } from '$lib/cli-callback';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';

  type Decision = 'approve' | 'deny';
  let { data }: PageProps = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()).registryAuth);
  const session = $derived(data.cliSession);
  const browserSession = getAuthSession();
  const accountChanged = $derived(
    data.user && resolveSessionUser($browserSession, data.user)?.id !== data.user.id
  );

  let action = $state<Decision | null>(null);
  let status = $state<'ready' | 'saving' | 'sending' | 'retry' | 'received' | 'closed' | 'signed-out' | 'changed'>('ready');
  let requestFailed = $state(false);
  let elapsed = $state(0);
  let resultTitle: HTMLElement | undefined = $state();
  let callback: string | undefined;
  let active: AbortController | undefined;
  const seconds = $derived(Math.max(0, Math.ceil(((session?.remainingMs ?? 0) - elapsed) / 1000)));
  const time = $derived(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
  const busy = $derived(status === 'saving' || status === 'sending');

  $effect(() => {
    const duration = session?.remainingMs ?? 0;
    const start = Date.now();
    elapsed = 0;
    action = null;
    callback = undefined;
    requestFailed = false;
    status = 'ready';
    if (!duration) return;

    const timer = setInterval(() => {
      elapsed = Date.now() - start;
      if (elapsed >= duration) {
        clearInterval(timer);
        callback = undefined;
      }
    }, 1000);
    return () => {
      clearInterval(timer);
      active?.abort();
      active = undefined;
      callback = undefined;
    };
  });

  async function focusResult() {
    await tick();
    resultTitle?.focus();
  }

  async function deliver() {
    if (!callback || status === 'sending') return;
    status = 'sending';
    const controller = new AbortController();
    active = controller;
    const timer = setTimeout(() => controller.abort(), 8000);
    const received = await notifyCli(callback, controller.signal);
    clearTimeout(timer);
    if (active !== controller) return;
    active = undefined;
    if (received || seconds <= 0) callback = undefined;
    status = received ? 'received' : 'retry';
    await focusResult();
  }

  async function authorize(decision: Decision) {
    if (!session || !data.user || accountChanged || status !== 'ready' || seconds <= 0) return;
    action = decision;
    requestFailed = false;
    status = 'saving';
    const controller = new AbortController();
    active = controller;
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch('/registry/auth/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          session_id: session.sessionId,
          expected_user_id: data.user.id,
          action: decision,
        }),
        signal: controller.signal,
      });
      if (active !== controller) return;
      if (res.status === 400 || res.status === 401 || res.status === 409) {
        status = res.status === 409 ? 'changed' : res.status === 401 ? 'signed-out' : 'closed';
        await focusResult();
        return;
      }
      if (!res.ok) throw new Error();
      const result = await res.json() as { redirect_url?: string };
      if (active !== controller) return;
      if (!result.redirect_url) throw new Error();
      callback = result.redirect_url;
    } catch {
      if (active !== controller) return;
      requestFailed = true;
      status = 'ready';
      return;
    } finally {
      clearTimeout(timer);
      if (active === controller) active = undefined;
    }
    await deliver();
  }

  function handleSignIn() {
    if (!session || seconds <= 0) return;
    signIn.social({
      provider: 'github',
      callbackURL: `/registry/auth/login?session=${encodeURIComponent(session.sessionId)}`,
    });
  }

  function getScopeDescription(scope: string): string {
    switch (scope) {
      case 'read': return messages.device.scopeRead;
      case 'write': return messages.device.scopeWrite;
      case 'publish': return messages.device.scopePublish;
      default: return scope;
    }
  }
</script>

<svelte:head>
  <title>{copy.title}</title>
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<div class="cli-auth-page">
  <div class="cli-auth-card">
    <div class="title">
      <img src="/favicon-256x256.png" alt="" width="52" height="52" />
      <h1>{copy.heading}</h1>
    </div>

    {#if status === 'received'}
      <div class:success-state={action === 'approve'} class:denied-state={action === 'deny'}>
        <div class="receipt" aria-hidden="true">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <circle cx="12" cy="12" r="10"/>
            <path d={action === 'approve' ? 'M9 12l2 2 4-4' : 'M15 9l-6 6M9 9l6 6'}/>
          </svg>
        </div>
        <h2 tabindex="-1" bind:this={resultTitle}>{action === 'approve' ? copy.successTitle : copy.deniedTitle}</h2>
        <p class="description">{action === 'approve' ? copy.successDescription : copy.deniedDescription}</p>
      </div>
    {:else if status === 'sending'}
      <p role="status">{copy.sending}</p>
    {:else if !session || status === 'closed' || (seconds <= 0 && !busy)}
      <div class="closed-state" role="status">
        <h2 tabindex="-1" bind:this={resultTitle}>
          {data.processed ? copy.processed : session && seconds <= 0 ? messages.common.expired : copy.noValidSession}
        </h2>
        <p class="hint">{copy.runLoginHint}</p>
      </div>
    {:else if status === 'changed' || (accountChanged && status === 'ready')}
      <div class="account-changed">
        <h2 tabindex="-1" bind:this={resultTitle}>{copy.accountChanged}</h2>
        <p class="description" role="status">{copy.checkAccount}</p>
        <Button variant="outline" onclick={() => window.location.reload()}>{copy.reload}</Button>
      </div>
    {:else if status === 'retry'}
      <div class="retry-state">
        <h2 tabindex="-1" bind:this={resultTitle}>{copy.disconnected}</h2>
        <p class="description">{action === 'approve' ? copy.checkTerminal : copy.denyPending}</p>
        <Button variant="outline" onclick={deliver}>{copy.retryDelivery}</Button>
        {#if action === 'approve'}<p class="hint">{copy.runLoginHint}</p>{/if}
      </div>
    {:else if !data.user || status === 'signed-out'}
      <p class="description" tabindex="-1" bind:this={resultTitle}>{copy.signInDescription}</p>

      <button type="button" onclick={handleSignIn} class="login-button">
        <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
          <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z"/>
        </svg>
        <span>{messages.device.signInWithGithub}</span>
      </button>
    {:else}
      <p class="description">
        {copy.requestDescription}
      </p>

      <div class="permissions">
        <div class="permissions-heading">
          <h2>{copy.permissionsRequested}</h2>
          <div class="session-expires" role="timer" aria-label={i18n.t(copy.expiresIn, { time })}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <circle cx="12" cy="12" r="9"/>
              <path d="M12 6v6l4 2"/>
            </svg>
            {time}
          </div>
        </div>
        <ul>
          {#each session.scopes as scope}
            <li>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" aria-hidden="true">
                <path d="M4 12l5 5L20 6"/>
              </svg>
              {getScopeDescription(scope)}
            </li>
          {/each}
        </ul>
      </div>

      <div class="user-info">
        <span>{messages.device.authorizingAs}</span>
        <Avatar
          src={data.user.image}
          alt=""
          fallback={data.user.name || ''}
          size="xs"
          border={false}
        />
        <strong>{data.user.name || data.user.email}</strong>
      </div>

      {#if requestFailed}
        <p class="failure" role="alert">{copy.requestFailed}</p>
      {/if}
      <div class="actions" aria-busy={busy}>
        <Button variant="cute" onclick={() => authorize('approve')} disabled={busy}>
          {busy && action === 'approve' ? messages.common.authorizing : messages.common.authorize}
        </Button>
        <Button variant="outline" onclick={() => authorize('deny')} disabled={busy}>
          {busy && action === 'deny' ? messages.common.processing : messages.common.deny}
        </Button>
      </div>
    {/if}
  </div>
</div>

<style>
  .cli-auth-page {
    min-height: calc(100vh - 4.5rem);
    min-height: calc(100svh - 4.5rem);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 2rem 1rem;
    background: var(--background);
  }

  .cli-auth-card {
    width: 100%;
    max-width: 448px;
    min-width: 0;
    overflow-wrap: anywhere;
    padding: 2rem;
    background: var(--card);
    border-radius: 1rem;
    border: 1px solid var(--border);
    text-align: center;
  }

  .title {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    margin-bottom: 1rem;
  }

  h1 {
    font-size: 1.5rem;
    font-weight: 700;
    line-height: 1.25;
  }

  h2 {
    font-size: 1.25rem;
    font-weight: 600;
    margin: 1rem 0 0.5rem;
  }

  .permissions-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.375rem;
    flex-wrap: wrap;
    margin-bottom: 0.5rem;
  }

  .permissions h2 {
    margin: 0;
    font-size: 0.875rem;
  }

  .description {
    color: var(--muted-foreground);
    text-wrap: balance;
  }

  .description:not(:last-child) {
    margin-bottom: 1.25rem;
  }

  .permissions {
    text-align: left;
    padding: 1rem;
    background: var(--background);
    border-radius: 0.5rem;
    margin-bottom: 1rem;
  }

  .permissions ul {
    list-style: none;
    padding: 0;
    margin: 0;
  }

  .permissions li {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.875rem;
    padding: 0.25rem 0;
  }

  .permissions li svg {
    color: var(--primary-text);
    flex-shrink: 0;
  }

  .session-expires {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    font-size: 0.8125rem;
    font-variant-numeric: tabular-nums;
    color: var(--muted-foreground);
  }

  .user-info {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 0.5rem;
    font-size: 0.875rem;
    color: var(--muted-foreground);
  }

  .user-info strong {
    color: var(--fg);
  }

  .login-button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.75rem;
    width: 100%;
    padding: 0.875rem 1.25rem;
    font-family: var(--font-button);
    font-size: 0.9375rem;
    font-weight: 600;
    border-radius: 9999px;
    cursor: pointer;
    border: none;
    background-color: #24292e;
    color: white;
    box-shadow: 0 4px 0 0 #0d1117;
    transition: transform 0.1s ease, box-shadow 0.1s ease;
  }

  .login-button:hover {
    background-color: #2d333b;
    transform: translateY(-2px);
    box-shadow: 0 6px 0 0 #0d1117;
  }

  .login-button:active {
    transform: translateY(2px);
    box-shadow: 0 2px 0 0 #0d1117;
  }

  .login-button svg {
    width: 20px;
    height: 20px;
  }

  .actions {
    display: flex;
    gap: 0.75rem;
    margin-top: 1.25rem;
  }

  .actions :global(.btn) {
    flex: 1;
  }

  .hint {
    color: var(--muted-foreground);
    font-size: 0.875rem;
  }

  .receipt {
    display: flex;
    justify-content: center;
    margin-top: 1.25rem;
  }

  .success-state .receipt {
    color: var(--primary);
  }

  .denied-state .receipt {
    color: var(--fg);
  }

  .retry-state .hint, .failure {
    margin-top: 1.25rem;
  }

  .failure {
    font-size: 0.875rem;
    font-weight: 600;
  }

  .cli-auth-card :global(button) {
    min-height: 44px;
    height: auto;
    white-space: normal;
    max-width: 100%;
  }

  .cli-auth-card :global(button:focus-visible) {
    outline: 3px solid var(--fg);
    outline-offset: 5px;
  }

  .cli-auth-card [tabindex="-1"] {
    border-radius: 0.375rem;
    scroll-margin-block: 6rem;
  }

  @media (max-width: 420px), (max-height: 640px) {
    .cli-auth-page {
      padding: 0.75rem;
    }

    .cli-auth-card {
      padding: 1rem 0.875rem 1.25rem;
    }

    .title {
      gap: 0.5rem;
      margin-bottom: 0.75rem;
    }

    .title img {
      width: 40px;
      height: 40px;
    }

    h1 {
      font-size: 1.25rem;
    }

    .description {
      font-size: 0.9375rem;
    }

    .permissions {
      padding: 0.75rem;
    }

    .permissions li {
      padding-block: 0.125rem;
    }

    .description:not(:last-child), .permissions {
      margin-bottom: 0.875rem;
    }

    .actions {
      margin-top: 0.875rem;
      flex-wrap: wrap;
    }

    .actions :global(.btn) {
      flex: 1 1 7rem;
      padding-inline: 0.5rem;
    }
  }
</style>
