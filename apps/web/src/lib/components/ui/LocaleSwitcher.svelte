<script lang="ts">
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import type { SupportedLocale } from '$lib/i18n/config';
  import { useI18n } from '$lib/i18n/runtime';
  import { ArrowDown01Icon, EarthIcon } from '@hugeicons/core-free-icons';

  const compactLocaleLabels: Record<SupportedLocale, string> = {
    en: 'EN', ca: 'CA', 'zh-CN': '简中', ja: '日本語', ko: '한국어',
  };
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const locales = $derived(i18n.availableLocales());
  const currentLocale = $derived(i18n.locale());
  const currentLabel = $derived(locales.find((locale) => locale.code === currentLocale)?.label);
  let Menu = $state<typeof import('./LocaleSelect.svelte').default | null>(null);
  let nativeFocused = $state(false);

  function loadNearViewport(node: HTMLElement) {
    const load = () => import('./LocaleSelect.svelte')
      .then((module) => { Menu = module.default; })
      .catch(() => { /* The native select remains usable. */ });
    if (!('IntersectionObserver' in window)) {
      void load();
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        observer.disconnect();
        void load();
      }
    }, { rootMargin: '300px' });
    observer.observe(node);
    return { destroy: () => observer.disconnect() };
  }
</script>

{#snippet trigger()}
  <HugeiconsIcon icon={EarthIcon} size={16} class="locale-icon" strokeWidth={1.9} />
  <span class="locale-label" aria-hidden="true">{compactLocaleLabels[currentLocale]}</span>
  <HugeiconsIcon icon={ArrowDown01Icon} size={14} strokeWidth={2} />
{/snippet}

<div use:loadNearViewport>
  {#if Menu && !nativeFocused}
    <Menu>{@render trigger()}</Menu>
  {:else}
    <div class="locale-switcher">
      {@render trigger()}
      <select value={currentLocale} aria-label={`${messages.footer.language}: ${currentLabel}`}
        onfocus={() => nativeFocused = true} onblur={() => nativeFocused = false}
        onchange={(event) => {
          const locale = locales.find((item) => item.code === event.currentTarget.value);
          if (locale) void i18n.switchLocale(locale.code);
        }}>
        {#each locales as locale (locale.code)}
          <option value={locale.code}>{locale.label}</option>
        {/each}
      </select>
    </div>
  {/if}
</div>

<style>
  :global(.locale-switcher) {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    min-height: 2.75rem;
    padding: 0.45rem 0.65rem;
    color: var(--foreground);
    background: var(--card);
    border: 2px solid var(--border-sketch);
    border-radius: var(--radius-full);
    box-shadow: 0 4px 0 var(--border-sketch);
    cursor: pointer;
  }
  :global(.locale-switcher:focus-visible) {
    outline: 3px solid var(--accent);
    outline-offset: 3px;
  }
  :global(.locale-switcher:hover), :global(.locale-switcher[data-state='open']) { border-color: var(--primary); }
  :global(.locale-switcher .locale-icon) { color: var(--primary); }
  .locale-label { font-size: 0.8rem; font-weight: 700; letter-spacing: 0.02em; }
  select { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
  .locale-switcher:focus-within { outline: 3px solid var(--accent); outline-offset: 3px; }
</style>
