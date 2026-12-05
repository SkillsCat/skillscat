<script lang="ts">
  import { browser } from '$app/environment';
  import { useI18n } from '$lib/i18n/runtime';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import { Sun02Icon, Moon02Icon } from '@hugeicons/core-free-icons';

  let isDark = $state(false);
  const i18n = useI18n();
  const messages = $derived(i18n.messages());

  function syncThemeDom(dark: boolean) {
    document.documentElement.classList.toggle('dark', dark);
    const meta = document.querySelector('meta[name="color-scheme"]');
    if (meta) {
      meta.setAttribute('content', dark ? 'dark' : 'light');
    }
  }

  function toggleTheme() {
    isDark = !isDark;
    if (browser) {
      syncThemeDom(isDark);
      localStorage.setItem('theme', isDark ? 'dark' : 'light');
    }
  }

  // Initialize theme on mount
  $effect(() => {
    if (browser) {
      const saved = localStorage.getItem('theme');
      const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
      isDark = saved === 'dark' || (!saved && prefersDark);
      syncThemeDom(isDark);
    }
  });
</script>

<button
  onclick={toggleTheme}
  class="theme-toggle"
  aria-label={isDark ? messages.theme.switchToLight : messages.theme.switchToDark}
>
  <span class="icon-wrapper" class:rotate={isDark}>
    {#if isDark}
      <HugeiconsIcon icon={Sun02Icon} size={18} strokeWidth={2} />
    {:else}
      <HugeiconsIcon icon={Moon02Icon} size={18} strokeWidth={2} />
    {/if}
  </span>
</button>

<style>
  .theme-toggle {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0.625rem;
    background: var(--card);
    border: 2px solid var(--border);
    border-radius: var(--radius-lg);
    color: var(--foreground);
    cursor: pointer;
    transition: all 0.25s cubic-bezier(0.175, 0.885, 0.32, 1.275);
  }

  .theme-toggle:hover {
    border-color: var(--primary);
    color: var(--primary);
    transform: scale(1.1);
  }

  .icon-wrapper {
    display: flex;
    transition: transform 0.3s cubic-bezier(0.175, 0.885, 0.32, 1.275);
  }

  .icon-wrapper.rotate {
    transform: rotate(180deg);
  }
</style>
