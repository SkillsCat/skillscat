<script lang="ts">
  import { onMount, tick } from 'svelte';
  import Avatar from '$lib/components/common/Avatar.svelte';
  import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
  import { localizeCategory } from '$lib/i18n/categories';
  import { useI18n } from '$lib/i18n/runtime';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import {
    Search01Icon,
    Cancel01Icon,
    StarIcon,
    Delete02Icon,
    GitBranchIcon,
    CodeIcon,
    RefreshIcon,
    Bug01Icon,
    EyeIcon,
    TestTubeIcon,
    SecurityLockIcon,
    SpeedTrain01Icon,
    FileScriptIcon,
    EarthIcon,
    Link01Icon,
    Database01Icon,
    DatabaseExportIcon,
    PaintBrush01Icon,
    AccessIcon,
    Settings01Icon,
    Activity01Icon,
    Folder01Icon,
    WorkflowSquare01Icon,
    SparklesIcon
  } from '@hugeicons/core-free-icons';
  import { CATEGORIES } from '$lib/constants';
  import {
    addSearchHistoryEntry,
    filterSearchHistory,
    watchSearchHistory,
    saveSearchHistory
  } from '$lib/search-history';

  interface Props {
    value?: string;
    placeholder?: string;
    onSearch?: (query: string) => void;
    onSelectSkill?: (skill: SkillSuggestion) => void;
    onSelectCategory?: (category: { slug: string; name: string }) => void;
    class?: string;
    showSuggestions?: boolean;
    suggestionMode?: 'categories' | 'skills';
    showHistory?: boolean;
    suggestionCategory?: string;
    autofocus?: boolean;
    initialSelection?: readonly [number, number];
    isLoading?: boolean;
  }

  interface SkillSuggestion {
    id: string;
    name: string;
    slug: string;
    repoOwner: string;
    repoName: string;
    stars: number;
    authorAvatar?: string | null;
  }

  interface SearchApiSkill {
    id?: string;
    name?: string;
    slug?: string;
    repoOwner?: string;
    repoName?: string;
    stars?: number;
    authorAvatar?: string | null;
  }

  interface SuggestionCacheEntry {
    skills: SkillSuggestion[];
    expiresAt: number;
  }

  let {
    value = $bindable(''),
    placeholder = '',
    onSearch,
    onSelectSkill,
    onSelectCategory,
    class: className = '',
    showSuggestions = true,
    suggestionMode = 'categories',
    showHistory = true,
    suggestionCategory = '',
    autofocus = false,
    initialSelection,
    isLoading = false
  }: Props = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const effectivePlaceholder = $derived(placeholder || messages.nav.searchSkills);

  const listId = $props.id();
  let composing = $state(false);
  let activeSlug = $state<string | null>(null);
  let isFocused = $state(false);
  let isFetchingSuggestions = $state(false);
  let searchFormEl: HTMLFormElement;
  let inputElement: HTMLInputElement;
  let skillSuggestions = $state<SkillSuggestion[]>([]);
  let suggestionLimit = $state(5);
  let suggestionsDropdownInlineStyle = $state('');
  let suggestionsLayoutFrame = 0;

  const MOBILE_SUGGESTION_LIMIT = 4;
  const DESKTOP_LIMIT_SHORT = 6;
  const DESKTOP_LIMIT_MEDIUM = 7;
  const DESKTOP_LIMIT_TALL = 8;
  const SUGGESTION_FETCH_DEBOUNCE_MS = 160;
  const CLIENT_SUGGESTION_CACHE_TTL_MS = 45_000;
  const CLIENT_SUGGESTION_CACHE_MAX_ENTRIES = 80;
  const NAVBAR_WIDE_SUG_CLASS = 'navbar-wide-sug';
  const DESKTOP_SUG_EXTRA_WIDTH = 24;
  const MOBILE_SUG_EXTRA_WIDTH = 12;
  const DESKTOP_SUG_VIEWPORT_GAP = 16;
  const MOBILE_SUG_VIEWPORT_GAP = 8;

  const enableWideNavbarSuggestions = $derived(
    className
      .split(/\s+/)
      .filter(Boolean)
      .includes(NAVBAR_WIDE_SUG_CLASS)
  );

  const suggestionCache = new Map<string, SuggestionCacheEntry>();
  let queryHistory = $state<string[]>([]);
  let showClearHistoryDialog = $state(false);

  function addQueryToHistory(query: string) {
    if (!showHistory) return;

    const nextEntries = addSearchHistoryEntry(queryHistory, query);
    if (nextEntries === queryHistory) return;

    saveSearchHistory(nextEntries);
  }

  const visibleQueryHistory = $derived(() => {
    if (!showHistory || !isFocused || !showSuggestions || composing) return [];
    return filterSearchHistory(queryHistory, value);
  });

  function getSuggestionLimit(): number {
    if (typeof window === 'undefined') return 5;

    const isDesktop = window.matchMedia('(min-width: 768px)').matches;
    if (!isDesktop) {
      return MOBILE_SUGGESTION_LIMIT;
    }

    const viewportHeight = window.innerHeight;
    if (viewportHeight >= 1000) return DESKTOP_LIMIT_TALL;
    if (viewportHeight >= 820) return DESKTOP_LIMIT_MEDIUM;
    return DESKTOP_LIMIT_SHORT;
  }

  onMount(() => {
    const updateSuggestionLimit = () => {
      suggestionLimit = getSuggestionLimit();
      scheduleSuggestionsDropdownLayout();
    };

    updateSuggestionLimit();
    const stopHistory = showHistory ? watchSearchHistory(entries => { queryHistory = entries; }) : undefined;

    if (autofocus) {
      requestAnimationFrame(() => {
        inputElement?.focus();
        if (inputElement) {
          const end = inputElement.value.length;
          const selection = initialSelection ?? [end, end];
          inputElement.setSelectionRange(selection[0], selection[1]);
        }
        isFocused = true;
      });
    }

    window.addEventListener('resize', updateSuggestionLimit);

    return () => {
      stopHistory?.();
      if (suggestionsLayoutFrame) cancelAnimationFrame(suggestionsLayoutFrame);
      window.removeEventListener('resize', updateSuggestionLimit);
    };
  });

  // Icon mapping for categories
  const categoryIcons: Record<string, typeof GitBranchIcon> = {
    'git': GitBranchIcon,
    'code-generation': CodeIcon,
    'refactoring': RefreshIcon,
    'debugging': Bug01Icon,
    'code-review': EyeIcon,
    'testing': TestTubeIcon,
    'security': SecurityLockIcon,
    'performance': SpeedTrain01Icon,
    'documentation': FileScriptIcon,
    'i18n': EarthIcon,
    'api': Link01Icon,
    'database': Database01Icon,
    'data-processing': DatabaseExportIcon,
    design: PaintBrush01Icon,
    'ui-components': PaintBrush01Icon,
    'accessibility': AccessIcon,
    'devops': Settings01Icon,
    'monitoring': Activity01Icon,
    'file-operations': Folder01Icon,
    'automation': WorkflowSquare01Icon,
    'productivity': SparklesIcon,
    'research': Search01Icon
  };

  // Filter category suggestions based on input
  const categorySuggestions = $derived(() => {
    if (!value.trim() || !isFocused || !showSuggestions || composing) return [];

    const query = value.toLowerCase();
    return CATEGORIES
      .map((category) => localizeCategory(category, i18n.locale()))
      .filter(cat =>
        cat.name.toLowerCase().includes(query) ||
        cat.slug.toLowerCase().includes(query)
      )
      .slice(0, suggestionLimit);
  });

  const items = $derived(suggestionMode === 'skills' ? skillSuggestions : categorySuggestions());
  const activeIndex = $derived(activeSlug === null ? -1 : items.findIndex(item => item.slug === activeSlug));
  const hasSuggestionItems = $derived(() => items.length > 0);

  const showSuggestionLoading = $derived(() => (
    suggestionMode === 'skills'
      && isFetchingSuggestions
      && isFocused
      && showSuggestions
      && value.trim().length >= 2
  ));

  const hasDropdownItems = $derived(() => (
    hasSuggestionItems() || visibleQueryHistory().length > 0 || showSuggestionLoading()
  ));

  const showInputLoading = $derived(() => isLoading || isFetchingSuggestions);

  // Fetch skill suggestions from the database-backed search API.
  $effect(() => {
    if (suggestionMode !== 'skills') {
      skillSuggestions = [];
      isFetchingSuggestions = false;
      return;
    }

    const query = value.trim();
    if (!query || query.length < 2 || !isFocused || !showSuggestions || composing) {
      skillSuggestions = [];
      isFetchingSuggestions = false;
      return;
    }

    const requestQuery = query.toLowerCase();
    const categoryScope = suggestionCategory.trim().toLowerCase();
    const cacheKey = `${requestQuery}:${suggestionLimit}:${categoryScope || '_'}`;
    const cached = suggestionCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      skillSuggestions = cached.skills;
      isFetchingSuggestions = false;
      return;
    }

    if (cached) {
      suggestionCache.delete(cacheKey);
    }

    const controller = new AbortController();
    let disposed = false;
    skillSuggestions = [];
    isFetchingSuggestions = true;

    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          q: query,
          limit: String(suggestionLimit)
        });
        if (categoryScope) {
          params.set('category', categoryScope);
        }

        const response = await fetch(`/api/search?${params.toString()}`, {
          signal: controller.signal
        });
        if (!response.ok) {
          if (!disposed) {
            skillSuggestions = [];
          }
          return;
        }

        const payload = await response.json() as {
          data?: {
            skills?: SearchApiSkill[];
          };
        };
        if (disposed || value.trim().toLowerCase() !== requestQuery) return;

        const skills = Array.isArray(payload?.data?.skills) ? payload.data.skills : [];
        const normalizedSkills = skills
          .filter((skill): skill is SearchApiSkill & { slug: string; name: string } => Boolean(skill?.slug && skill?.name))
          .map((skill) => ({
            id: skill.id || skill.slug,
            name: skill.name,
            slug: skill.slug,
            repoOwner: skill.repoOwner || '',
            repoName: skill.repoName || '',
            stars: Number(skill.stars || 0),
            authorAvatar: skill.authorAvatar || undefined
          }));

        skillSuggestions = normalizedSkills;
        suggestionCache.set(cacheKey, {
          skills: normalizedSkills,
          expiresAt: Date.now() + CLIENT_SUGGESTION_CACHE_TTL_MS
        });

        if (suggestionCache.size > CLIENT_SUGGESTION_CACHE_MAX_ENTRIES) {
          const oldestKey = suggestionCache.keys().next().value;
          if (oldestKey) suggestionCache.delete(oldestKey);
        }
      } catch (error) {
        if (!disposed && (error as DOMException).name !== 'AbortError') {
          skillSuggestions = [];
        }
      } finally {
        if (!disposed) {
          isFetchingSuggestions = false;
        }
      }
    }, SUGGESTION_FETCH_DEBOUNCE_MS);

    return () => {
      disposed = true;
      isFetchingSuggestions = false;
      clearTimeout(timer);
      controller.abort();
    };
  });

  function commitSearch(query = value) {
    isFocused = false;
    isFetchingSuggestions = false;
    skillSuggestions = [];
    addQueryToHistory(query);
    onSearch?.(query);
  }

  function handleSubmit(e: Event) {
    e.preventDefault();
    if (!composing) commitSelection();
  }

  function commitSelection() {
    const selected = items[activeIndex];
    activeSlug = null;
    if (!selected) commitSearch();
    else if ('repoOwner' in selected) selectSkillSuggestion(selected);
    else selectCategorySuggestion(selected);
  }

  function dismissSuggestions() {
    activeSlug = null;
    isFocused = false;
  }

  function handleFocusOut(event: FocusEvent) {
    // Tabbing to clear/history controls must not remove them mid-interaction.
    if (!(event.relatedTarget instanceof Node && searchFormEl.contains(event.relatedTarget))) {
      dismissSuggestions();
    } else {
      activeSlug = null;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    // Some IMEs deliver the composition-ending Enter with keyCode 229.
    if (e.defaultPrevented || composing || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      commitSelection();
    } else if (e.key === 'Escape') {
      if (hasDropdownItems()) e.preventDefault();
      dismissSuggestions();
    } else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      isFocused = true;
      const next = activeIndex < 0
        ? e.key === 'ArrowDown' ? 0 : items.length - 1
        : activeIndex + (e.key === 'ArrowDown' ? 1 : -1);
      if (!items[next]) return;
      e.preventDefault();
      activeSlug = items[next].slug;
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else if (['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(e.key)) {
      activeSlug = null;
    }
  }

  function selectCategorySuggestion(category: { slug: string; name: string }) {
    isFocused = false;
    addQueryToHistory(category.name);
    value = category.name;

    if (onSelectCategory) {
      onSelectCategory(category);
      return;
    }

    onSearch?.(category.name);
  }

  function selectSkillSuggestion(skill: SkillSuggestion) {
    isFocused = false;
    addQueryToHistory(skill.name);
    value = skill.name;

    if (onSelectSkill) {
      onSelectSkill(skill);
      return;
    }

    onSearch?.(skill.name);
  }

  function selectHistoryQuery(query: string) {
    isFocused = false;
    addQueryToHistory(query);
    value = query;
    onSearch?.(query);
  }

  async function closeHistoryDialog() {
    showClearHistoryDialog = false;
    // The trigger lives inside the dropdown and unmounts on focusout.
    await tick();
    inputElement?.focus({ preventScroll: true });
  }

  function clearQueryHistory() {
    saveSearchHistory([]);
    void closeHistoryDialog();
  }

  function clearSearch() {
    activeSlug = null;
    value = '';
    isFocused = true;
    inputElement?.focus();
  }

  function updateSuggestionsDropdownLayout() {
    if (typeof window === 'undefined' || !enableWideNavbarSuggestions || !searchFormEl) {
      suggestionsDropdownInlineStyle = '';
      return;
    }

    const rect = searchFormEl.getBoundingClientRect();
    if (!rect.width) {
      suggestionsDropdownInlineStyle = '';
      return;
    }

    const isDesktop = window.matchMedia('(min-width: 768px)').matches;
    const viewportGap = isDesktop ? DESKTOP_SUG_VIEWPORT_GAP : MOBILE_SUG_VIEWPORT_GAP;
    const extraWidth = isDesktop ? DESKTOP_SUG_EXTRA_WIDTH : MOBILE_SUG_EXTRA_WIDTH;
    const maxWidth = Math.max(0, window.innerWidth - viewportGap * 2);
    const width = Math.min(rect.width + extraWidth, maxWidth);

    if (width <= 0) {
      suggestionsDropdownInlineStyle = '';
      return;
    }

    const idealLeft = rect.left - (width - rect.width) / 2;
    const minLeft = viewportGap;
    const maxLeft = Math.max(viewportGap, window.innerWidth - viewportGap - width);
    const clampedLeft = Math.min(Math.max(idealLeft, minLeft), maxLeft);
    const leftOffset = clampedLeft - rect.left;

    suggestionsDropdownInlineStyle = `left: ${leftOffset}px; width: ${width}px; right: auto;`;
  }

  function scheduleSuggestionsDropdownLayout() {
    if (typeof window === 'undefined') return;

    if (suggestionsLayoutFrame) cancelAnimationFrame(suggestionsLayoutFrame);
    suggestionsLayoutFrame = requestAnimationFrame(() => {
      suggestionsLayoutFrame = 0;
      updateSuggestionsDropdownLayout();
    });
  }

  function formatStars(stars: number): string {
    return i18n.formatCompactNumber(stars);
  }

  $effect(() => {
    if (!enableWideNavbarSuggestions) {
      suggestionsDropdownInlineStyle = '';
      return;
    }

    const hasHistory = visibleQueryHistory().length > 0;
    const hasSuggestions = hasSuggestionItems();

    isFocused;
    value;

    if ((!hasHistory && !hasSuggestions) || !isFocused) {
      suggestionsDropdownInlineStyle = '';
      return;
    }

    scheduleSuggestionsDropdownLayout();
  });
</script>

<form
  bind:this={searchFormEl}
  action={onSearch ? i18n.href('/search') : undefined}
  onsubmit={handleSubmit}
  onfocusout={handleFocusOut}
  class="search-form {className}"
>
  <!-- Search Input -->
  <div class="search-input-wrapper">
    <div class="search-icon">
      <HugeiconsIcon icon={Search01Icon} size={18} strokeWidth={2} />
    </div>

    <input
      bind:this={inputElement}
      type="search"
      name="q"
      enterkeyhint="search"
      role="combobox"
      aria-label={effectivePlaceholder}
      aria-autocomplete="list"
      aria-expanded={hasSuggestionItems()}
      aria-controls={hasSuggestionItems() ? listId : undefined}
      aria-activedescendant={activeIndex < 0 ? undefined : `${listId}-${activeIndex}`}
      bind:value
      onkeydown={handleKeydown}
      oninput={() => { activeSlug = null; isFocused = true; }}
      oncompositionstart={() => { composing = true; activeSlug = null; }}
      oncompositionend={() => { composing = false; }}
      onfocus={() => { isFocused = true; }}
      placeholder={effectivePlaceholder}
      class="search-input"
      autocomplete="off"
    />

    <div class="input-actions">
      {#if showInputLoading()}
        <span class="loading-indicator" aria-label={messages.common.loading} role="status">
          <span class="loading-spinner"></span>
        </span>
      {:else if value}
        <button
          type="button"
          onclick={clearSearch}
          class="clear-btn"
          aria-label={messages.searchBox.clearSearch}
        >
          <HugeiconsIcon icon={Cancel01Icon} size={16} strokeWidth={2.5} />
        </button>
      {/if}
    </div>
  </div>

  <!-- Suggestions Dropdown -->
  {#if hasDropdownItems()}
    <div class="suggestions-dropdown" style={suggestionsDropdownInlineStyle}>
      <div class="suggestions-list">
        {#if visibleQueryHistory().length > 0}
          <div class="history-header">
            <span class="history-title">{messages.searchBox.recentSearches}</span>
            <button
              type="button"
              onmousedown={event => event.preventDefault()}
              class="history-clear-btn"
              aria-haspopup="dialog"
              aria-label={messages.searchBox.clearSearchHistory}
              onclick={() => showClearHistoryDialog = true}
            >
              <HugeiconsIcon icon={Delete02Icon} size={14} strokeWidth={2.25} />
            </button>
          </div>

          <div class="history-chips">
            {#each visibleQueryHistory() as historyQuery (historyQuery)}
              <button
                type="button"
                onclick={() => selectHistoryQuery(historyQuery)}
                onmousedown={event => event.preventDefault()}
                class="history-chip"
              >
                {historyQuery}
              </button>
            {/each}
          </div>

          {#if hasSuggestionItems()}
            <div class="suggestions-divider"></div>
          {/if}
        {/if}

        {#if showSuggestionLoading() && skillSuggestions.length === 0}
          <div class="suggestion-loading" role="status" aria-live="polite">
            <span class="loading-spinner"></span>
            <span>{messages.common.loading}</span>
          </div>
        {/if}
        {#if hasSuggestionItems()}
          <div role="listbox" id={listId} aria-label={effectivePlaceholder}>
            {#each items as item, index (item.slug)}
              <button
                type="button"
                onclick={() => 'repoOwner' in item ? selectSkillSuggestion(item) : selectCategorySuggestion(item)}
                role="option"
                tabindex="-1"
                id="{listId}-{index}"
                aria-selected={activeIndex === index}
                onmousedown={event => event.preventDefault()}
                class="suggestion-item"
              >
                {#if 'repoOwner' in item}
                  <span class="suggestion-avatar">
                    <Avatar
                      src={item.authorAvatar}
                      fallback={item.repoOwner || item.name}
                      alt={item.repoOwner || item.name}
                      size="sm"
                      shape="circle"
                      githubLogin={item.repoOwner}
                    />
                  </span>
                  <span class="suggestion-content">
                    <span class="suggestion-name">{item.name}</span>
                    <span class="suggestion-meta-row">
                      <span class="suggestion-author">
                        {i18n.t(messages.searchBox.suggestionByRepo, {
                          owner: item.repoOwner,
                          repo: item.repoName ? `/${item.repoName}` : '',
                        })}
                      </span>
                      <span class="suggestion-stars">
                        <HugeiconsIcon icon={StarIcon} size={12} strokeWidth={2} />
                        {formatStars(item.stars)}
                      </span>
                    </span>
                  </span>
                {:else}
                  <span class="suggestion-icon">
                    <HugeiconsIcon icon={categoryIcons[item.slug]} size={18} strokeWidth={2} />
                  </span>
                  <span class="suggestion-name">
                    {item.name}
                  </span>
                {/if}
              </button>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  {/if}
</form>

<ConfirmDialog
  open={showClearHistoryDialog}
  title={messages.searchBox.clearSearchHistory}
  description={messages.searchBox.clearSearchHistoryDescription}
  confirmText={messages.searchBox.clearAll}
  cancelText={messages.common.cancel}
  onConfirm={clearQueryHistory}
  onCancel={closeHistoryDialog}
  danger={true}
/>

<style>
  .search-form {
    position: relative;
  }

  .search-input-wrapper {
    --input-shadow-offset: 3px;
    --input-shadow-color: oklch(75% 0.02 85);

    position: relative;
    display: flex;
    align-items: center;
    box-shadow: 0 var(--input-shadow-offset) 0 0 var(--input-shadow-color);
    border-radius: var(--radius-full);
    transform: translateY(0);
    transition:
      transform 0.15s ease,
      box-shadow 0.15s ease;
  }

  .search-input-wrapper:focus-within {
    --input-shadow-offset: 1px;
    transform: translateY(2px);
  }

  :global(.dark) .search-input-wrapper {
    --input-shadow-color: oklch(25% 0.02 85);
  }

  .search-icon {
    position: absolute;
    left: 0.875rem;
    top: 50%;
    transform: translateY(-50%);
    color: var(--fg-subtle);
    pointer-events: none;
    z-index: 1;
    display: flex;
    align-items: center;
    transition: color 0.15s ease;
  }

  .search-input-wrapper:focus-within .search-icon {
    color: var(--primary);
  }

  .search-input {
    width: 100%;
    padding: 0.625rem 2.75rem 0.625rem 2.75rem;
    font-size: 0.875rem;
    font-family: var(--font-sans);
    color: var(--foreground);
    background: var(--card);
    border: 2px solid var(--border);
    border-radius: var(--radius-full);
    outline: none;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }

  .search-input[type='search'] {
    appearance: textfield;
  }

  .search-input::-webkit-search-decoration,
  .search-input::-webkit-search-cancel-button,
  .search-input::-webkit-search-results-button,
  .search-input::-webkit-search-results-decoration {
    appearance: none;
    -webkit-appearance: none;
    display: none;
  }

  .search-input:focus {
    border-color: var(--primary);
    background: var(--background);
  }

  .search-input::placeholder {
    color: var(--muted-foreground);
  }

  .input-actions {
    position: absolute;
    right: 0.5rem;
    top: 50%;
    transform: translateY(-50%);
    z-index: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 32px;
    min-height: 32px;
  }

  .clear-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    padding: 0.375rem;
    background: none;
    border: none;
    color: var(--fg-subtle);
    cursor: pointer;
    border-radius: 9999px;
    transition: all 0.15s ease;
  }

  .loading-indicator {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 32px;
    height: 32px;
    color: var(--primary);
  }

  .loading-spinner {
    width: 16px;
    height: 16px;
    border: 2px solid var(--border);
    border-top-color: var(--primary);
    border-radius: 9999px;
    animation: search-spin 0.75s linear infinite;
  }

  .clear-btn:hover {
    color: var(--fg);
    background: var(--muted);
  }

  .suggestions-dropdown {
    position: absolute;
    top: 100%;
    left: 0;
    width: 100%;
    margin-top: 0.5rem;
    z-index: 50;
    background: var(--card);
    border: 2px solid var(--border);
    border-radius: var(--radius-xl);
    box-shadow: var(--shadow-lg);
    overflow: hidden;
  }

  .suggestions-list {
    max-height: min(32rem, 55dvh);
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 0.5rem;
  }

  .history-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.375rem 0.5rem 0.5rem;
  }

  .history-title {
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--fg-subtle);
    text-transform: uppercase;
  }

  .history-clear-btn {
    width: 1.5rem;
    height: 1.5rem;
    border: none;
    background: transparent;
    border-radius: var(--radius-sm);
    color: var(--fg-subtle);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: all 0.15s ease;
  }

  .history-clear-btn:hover {
    color: var(--destructive);
    background: var(--primary-subtle);
  }

  .history-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem;
    padding: 0 0.5rem 0.25rem;
  }

  .history-chip {
    max-width: 100%;
    display: inline-flex;
    align-items: center;
    min-height: 1.75rem;
    padding: 0.25rem 0.625rem;
    border: 1.5px solid var(--border);
    border-radius: var(--radius-full);
    background: var(--background);
    color: var(--foreground);
    font-size: 0.75rem;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    transition: all 0.15s ease;
  }

  .history-chip:hover {
    color: var(--primary);
    border-color: var(--primary);
    background: var(--primary-subtle);
  }

  .suggestions-divider {
    height: 1px;
    margin: 0.5rem 0.375rem;
    background: var(--border);
  }

  .suggestion-loading {
    display: flex;
    align-items: center;
    gap: 0.625rem;
    padding: 0.75rem;
    font-size: 0.8125rem;
    color: var(--fg-muted);
  }

  .suggestion-loading .loading-spinner {
    width: 14px;
    height: 14px;
  }

  .suggestion-item {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.625rem 0.75rem;
    min-height: 44px;
    background: none;
    border: none;
    border-radius: var(--radius-md);
    cursor: pointer;
    text-align: left;
    transition: all 0.15s ease;
  }

  .suggestion-item[aria-selected="true"] {
    background: var(--primary-subtle);
    outline: 2px solid var(--foreground);
    outline-offset: -2px;
  }

  .suggestion-item:hover {
    background: var(--primary-subtle);
  }

  .suggestion-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: 2rem;
    background: var(--primary-subtle);
    border: 2px solid var(--primary);
    border-radius: var(--radius-md);
    color: var(--primary);
    flex-shrink: 0;
    transition: all 0.15s ease;
  }

  .suggestion-item:hover .suggestion-icon {
    background: var(--primary);
    color: var(--primary-foreground);
  }

  .suggestion-name {
    overflow-wrap: anywhere;
    font-size: 0.875rem;
    font-weight: 500;
    color: var(--foreground);
  }

  .suggestion-content {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    gap: 0.125rem;
  }

  .suggestion-avatar {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .suggestion-meta-row {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    min-width: 0;
    font-size: 0.75rem;
    color: var(--muted-foreground);
  }

  .suggestion-author {
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .suggestion-stars {
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    flex-shrink: 0;
  }

  .suggestion-item:is(:hover, [aria-selected="true"]) .suggestion-meta-row {
    color: var(--foreground);
  }

  @media (pointer: coarse) {
    .search-input { font-size: 1rem; }
  }

  @keyframes search-spin {
    to {
      transform: rotate(360deg);
    }
  }

</style>
