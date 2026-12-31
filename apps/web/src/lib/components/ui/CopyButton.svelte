<script lang="ts">
  import { onDestroy } from 'svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import { Copy01Icon, Tick01Icon } from '@hugeicons/core-free-icons';

  interface Props {
    text: string;
    showLabel?: boolean;
    label?: string;
    size?: 'sm' | 'md';
    class?: string;
  }

  let { text, size = 'md', showLabel = size !== 'sm', label, class: className = '' }: Props = $props();
  let copied = $state(false);
  let failed = $state(false);
  let reset: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(reset));
  const i18n = useI18n();
  const messages = $derived(i18n.messages());

  async function copyToClipboard() {
    clearTimeout(reset);
    copied = failed = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      failed = true;
    }
    reset = setTimeout(() => { copied = failed = false; }, failed ? 6000 : 2000);
  }

  const iconSize = $derived(size === 'sm' ? 14 : 16);
</script>

<button
  type="button"
  onclick={copyToClipboard}
  class="copy-button copy-button-{size} {copied ? 'copied' : ''} {className}"
  aria-label={copied ? messages.common.copied : label || messages.common.copy}
>
  <span class="icon-wrapper {copied ? 'wiggle' : ''}">
    {#if copied}
      <HugeiconsIcon icon={Tick01Icon} size={iconSize} strokeWidth={2.5} />
    {:else}
      <HugeiconsIcon icon={Copy01Icon} size={iconSize} strokeWidth={2.5} />
    {/if}
  </span>
  {#if showLabel}
    <span class="button-text">
      {copied ? messages.common.copied : messages.common.copy}
    </span>
  {/if}
</button>
{#if failed}
  <span class="copy-error" role="alert">{messages.common.copyFailed}</span>
{/if}

<style>
  .copy-error {
    font-size: 0.8125rem;
    color: var(--destructive-text);
    overflow-wrap: anywhere;
  }

  .copy-button {
    --btn-shadow-offset: 4px;
    --btn-shadow-color: oklch(50% 0.22 55);

    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-family: var(--font-button);
    font-weight: 600;
    background: var(--primary);
    color: var(--on-orange);
    border: none;
    box-shadow: 0 var(--btn-shadow-offset) 0 0 var(--btn-shadow-color);
    cursor: pointer;
    transform: translateY(0);
    transition:
      transform 0.15s cubic-bezier(0.175, 0.885, 0.32, 1.275),
      box-shadow 0.15s ease,
      background-color 0.15s ease;
  }

  .copy-button-md {
    padding: 0.625rem 1rem;
    font-size: 0.9375rem;
    border-radius: var(--radius-lg);
  }

  .copy-button-sm {
    padding: 0.375rem 0.625rem;
    font-size: 0.75rem;
    border-radius: var(--radius-md);
    --btn-shadow-offset: 3px;
  }

  .copy-button:hover {
    background: var(--primary-hover);
    transform: translateY(-2px);
    --btn-shadow-offset: 6px;
  }

  .copy-button-sm:hover {
    --btn-shadow-offset: 4px;
  }

  .copy-button:active {
    --btn-shadow-offset: 1px;
    transform: translateY(2px);
  }

  /* Copied state - green with cute shadow */
  .copy-button.copied {
    --btn-shadow-color: oklch(45% 0.15 145);
    color: white;
    background: oklch(47% 0.15 145);
    transform: translateY(-1px);
    --btn-shadow-offset: 3px;
  }

  .copy-button-sm.copied {
    --btn-shadow-offset: 2px;
    transform: translateY(0);
  }

  /* Dark mode */
  :root.dark .copy-button {
    --btn-shadow-color: oklch(40% 0.20 55);
  }

  :root.dark .copy-button.copied {
    --btn-shadow-color: oklch(35% 0.12 145);
    background: oklch(50% 0.15 145);
  }

  .icon-wrapper {
    display: flex;
    align-items: center;
    transition: transform 0.2s ease;
  }

  .icon-wrapper.wiggle {
    animation: wiggle 0.5s ease-in-out;
  }

  @keyframes wiggle {
    0%, 100% { transform: rotate(0deg); }
    25% { transform: rotate(-10deg); }
    75% { transform: rotate(10deg); }
  }

  .button-text {
    line-height: 1;
  }
</style>
