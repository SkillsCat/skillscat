<script lang="ts">
  import CatalogHeading from '$lib/components/layout/CatalogHeading.svelte';
  import { stripSeoLocale } from '$lib/seo/locale-path';
  import { buildSearchPath, newSearchPath } from '$lib/search-pagination';
  import { goto } from '$app/navigation';
  import { navigating } from '$app/stores';
  import SearchBox from '$lib/components/common/SearchBox.svelte';
  import SEO from '$lib/components/common/SEO.svelte';
  import Grid from '$lib/components/layout/Grid.svelte';
  import SkillCard from '$lib/components/skill/SkillCard.svelte';
  import Section from '$lib/components/layout/Section.svelte';
  import EmptyState from '$lib/components/feedback/EmptyState.svelte';
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import { CATEGORIES } from '$lib/constants';
  import { localizeCategory } from '$lib/i18n/categories';
  import { useI18n } from '$lib/i18n/runtime';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import {
    Search01Icon,
    Fire03Icon,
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
    SparklesIcon,
    CloudIcon,
    FlowIcon,
    SmartPhone01Icon,
    AiGenerativeIcon,
    AiBrain01Icon,
    AiChat01Icon,
    Mail01Icon,
    Share01Icon,
    Edit01Icon,
    MessageIcon,
    LockPasswordIcon,
    Loading01Icon,
    Analytics01Icon,
    ConsoleIcon,
    DocumentCodeIcon,
    LayoutIcon,
    CheckListIcon,
    CubeIcon,
    MoneyBag01Icon,
    BitcoinIcon,
    JusticeScale01Icon,
    MortarboardIcon,
    GameboyIcon
  } from '@hugeicons/core-free-icons';
  import type { SkillCardData } from '$lib/types';

  interface PaginationData {
    currentPage: number;
    totalPages: number;
    totalItems: number;
    itemsPerPage: number;
    baseUrl: string;
  }

  interface Props {
    data: {
      query: string;
      skills: SkillCardData[];
      matchedCategories: typeof CATEGORIES;
      pagination: PaginationData | null;
    };
  }

  let { data }: Props = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());

  let searchValue = $derived(data.query);
  const localizedMatchedCategories = $derived(
    data.matchedCategories.map((category) => localizeCategory(category, i18n.locale()))
  );
  const isSearchNavigating = $derived(stripSeoLocale($navigating?.to?.url.pathname ?? '') === '/search');
  const currentPage = $derived(data.pagination?.currentPage ?? 1);
  const totalSkillCount = $derived(data.pagination?.totalItems ?? data.skills.length);
  const pageRangeStart = $derived(
    data.pagination
      ? (data.pagination.currentPage - 1) * data.pagination.itemsPerPage + 1
      : data.skills.length > 0
        ? 1
        : 0
  );
  const pageRangeEnd = $derived(
    data.pagination
      ? Math.min(data.pagination.currentPage * data.pagination.itemsPerPage, data.pagination.totalItems)
      : data.skills.length
  );

  const canonicalPath = $derived(
    data.query ? buildSearchPath(data.query, currentPage, data.pagination?.itemsPerPage) : '/search'
  );
  const prevUrl = $derived(
    data.query && data.pagination && data.pagination.currentPage > 1
      ? buildSearchPath(data.query, data.pagination.currentPage - 1, data.pagination.itemsPerPage)
      : ''
  );
  const nextUrl = $derived(
    data.query && data.pagination && data.pagination.currentPage < data.pagination.totalPages
      ? buildSearchPath(data.query, data.pagination.currentPage + 1, data.pagination.itemsPerPage)
      : ''
  );

  // Icon mapping for categories
  const categoryIcons: Record<string, typeof GitBranchIcon> = {
    'code-generation': CodeIcon,
    'refactoring': RefreshIcon,
    'debugging': Bug01Icon,
    'testing': TestTubeIcon,
    'code-review': EyeIcon,
    'git': GitBranchIcon,
    'api': Link01Icon,
    'database': Database01Icon,
    'auth': LockPasswordIcon,
    'caching': Loading01Icon,
    design: PaintBrush01Icon,
    'ui-components': PaintBrush01Icon,
    'accessibility': AccessIcon,
    'animation': SparklesIcon,
    'responsive': SmartPhone01Icon,
    'ci-cd': FlowIcon,
    'docker': CubeIcon,
    'kubernetes': Settings01Icon,
    'cloud': CloudIcon,
    'monitoring': Activity01Icon,
    'security': SecurityLockIcon,
    'performance': SpeedTrain01Icon,
    'linting': CheckListIcon,
    'types': DocumentCodeIcon,
    'documentation': FileScriptIcon,
    'comments': MessageIcon,
    'i18n': EarthIcon,
    'data-processing': DatabaseExportIcon,
    'analytics': Analytics01Icon,
    'scraping': Search01Icon,
    'prompts': AiChat01Icon,
    'embeddings': AiBrain01Icon,
    'agents': AiGenerativeIcon,
    'ml-ops': AiGenerativeIcon,
    'automation': WorkflowSquare01Icon,
    'file-ops': Folder01Icon,
    'cli': ConsoleIcon,
    'templates': LayoutIcon,
    'writing': Edit01Icon,
    'email': Mail01Icon,
    'social': Share01Icon,
    'seo': Search01Icon,
    'finance': MoneyBag01Icon,
    'research': Search01Icon,
    'web3-crypto': BitcoinIcon,
    'legal': JusticeScale01Icon,
    'academic': MortarboardIcon,
    'game-dev': GameboyIcon
  };

  const pageTitle = $derived(
    data.query
      ? `${i18n.t(messages.searchPage.titleWithQuery, { query: data.query })}${currentPage > 1 ? i18n.t(messages.common.pageSuffix, { page: currentPage }) : ''} - SkillsCat`
      : `${messages.searchPage.title} - SkillsCat`
  );
  const pageDescription = $derived(messages.searchPage.startDescription);

  function handleSearch(newQuery: string) {
    const normalized = newQuery.trim();
    if (!normalized) {
      if (data.query) {
        void goto(i18n.href('/search'));
      }
      return;
    }

    if (normalized === data.query && currentPage === 1) {
      return;
    }

    void goto(i18n.href(newSearchPath(normalized)));
  }

  function handleCategorySelect(category: { slug: string }) {
    void goto(i18n.href(`/category/${encodeURIComponent(category.slug)}`));
  }
</script>

<SEO
  title={pageTitle}
  description={pageDescription}
  url={canonicalPath}
  noindex
  robots="noindex, follow, noarchive"
  {prevUrl}
  {nextUrl}
  structuredData={null}
/>

<div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-8">
  <div class="mb-4 sm:mb-8">
    <CatalogHeading title={messages.searchPage.title}>
      {#snippet icon()}
        <HugeiconsIcon icon={Search01Icon} strokeWidth={2} />
      {/snippet}
    </CatalogHeading>
    <div class="max-w-xl mt-4">
      <SearchBox
        bind:value={searchValue}
        onSearch={handleSearch}
        onSelectCategory={handleCategorySelect}
        placeholder={messages.searchPage.placeholder}
        isLoading={isSearchNavigating}
      />
    </div>
  </div>

  {#if data.query}
    <div class="search-results-shell" data-loading={isSearchNavigating ? '' : undefined} aria-busy={isSearchNavigating}>
      {#if isSearchNavigating}
        <div class="search-loading-banner" role="status" aria-live="polite">
          <span class="loading-spinner"></span>
          <span>{messages.common.loading}</span>
        </div>
      {/if}

      <div class="summary-row mb-4 sm:mb-8 text-fg-muted">
        <span class="hidden sm:inline">
          {i18n.t(messages.searchPage.summary, {
            skills: totalSkillCount,
            categories: localizedMatchedCategories.length,
            query: data.query,
          })}
        </span>

        {#if totalSkillCount > 0}
          <span class="summary-divider hidden sm:inline" aria-hidden="true">•</span>
          <span>
            {i18n.t(messages.lists.showingRange, {
              start: pageRangeStart,
              end: pageRangeEnd,
              total: totalSkillCount,
            })}
          </span>
        {/if}
      </div>

      {#if localizedMatchedCategories.length > 0}
        <Section title={messages.searchPage.categoriesSection} class="mb-8">
          <div class="category-chips">
            {#each localizedMatchedCategories as category (category.slug)}
              <a
                href={i18n.href(`/category/${category.slug}`)}
                class="category-chip"
              >
                <span class="category-chip-icon">
                  <HugeiconsIcon icon={categoryIcons[category.slug] || SparklesIcon} size={18} strokeWidth={2} />
                </span>
                <span class="font-medium text-fg">{category.name}</span>
              </a>
            {/each}
          </div>
        </Section>
      {/if}

      {#if data.skills.length > 0}
        <Section title={messages.searchPage.skillsSection}>
          <Grid cols={3}>
            {#each data.skills as skill (skill.id)}
              <SkillCard {skill} githubLogin={skill.repoOwner} />
            {/each}
          </Grid>
        </Section>
      {/if}

      {#if data.skills.length === 0 && data.matchedCategories.length === 0}
        <EmptyState
          title={messages.searchPage.noResultsTitle}
          compactOnMobile
          description={i18n.t(messages.searchPage.noResultsDescription, { query: data.query })}
          actionText={messages.common.browseTrendingSkills}
          actionHref={i18n.href('/trending')}
        >
          {#snippet icon()}
            <HugeiconsIcon icon={Search01Icon} size={40} strokeWidth={1.5} />
          {/snippet}
        </EmptyState>
      {/if}

      {#if data.pagination && data.pagination.totalPages > 1}
        <Pagination
          currentPage={data.pagination.currentPage}
          totalPages={data.pagination.totalPages}
          totalItems={data.pagination.totalItems}
          itemsPerPage={data.pagination.itemsPerPage}
          baseUrl={data.pagination.baseUrl}
          maxCrawlablePage={1}
        />
      {/if}
    </div>
  {:else}
    <div class="flex flex-wrap gap-3 sm:hidden">
      <a class="browse-link" href={i18n.href('/trending')}>
        <HugeiconsIcon icon={Fire03Icon} size={18} strokeWidth={1.75} />
        {messages.nav.trending}
      </a>
      <a class="browse-link" href={i18n.href('/categories')}>
        <HugeiconsIcon icon={Folder01Icon} size={18} strokeWidth={1.75} />
        {messages.nav.categories}
      </a>
    </div>
    <div class="hidden sm:block">
      <EmptyState
        title={messages.searchPage.startTitle}
        description={messages.searchPage.startDescription}
      >
        {#snippet icon()}
          <HugeiconsIcon icon={Search01Icon} size={40} strokeWidth={1.5} />
        {/snippet}
      </EmptyState>
    </div>
  {/if}
</div>

<style>
  .browse-link {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 44px;
    padding: 0.5rem 0.875rem;
    color: var(--foreground);
    font-size: 0.875rem;
    font-weight: 600;
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .browse-link:hover {
    border-color: var(--primary);
    color: var(--primary-text);
  }

  .search-results-shell {
    position: relative;
    transition: opacity 0.18s ease;
  }

  .search-results-shell[data-loading] {
    opacity: 0.6;
    pointer-events: none;
  }

  .search-loading-banner {
    display: inline-flex;
    align-items: center;
    gap: 0.625rem;
    margin-bottom: 1rem;
    padding: 0.625rem 0.875rem;
    font-size: 0.875rem;
    color: var(--fg-muted);
    background: var(--bg-subtle);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
  }

  .loading-spinner {
    width: 16px;
    height: 16px;
    border: 2px solid var(--border);
    border-top-color: var(--primary);
    border-radius: 9999px;
    animation: search-page-spin 0.75s linear infinite;
  }

  .summary-row {
    overflow-wrap: anywhere;
    display: flex;
    flex-wrap: wrap;
    gap: 0.375rem 0.625rem;
    align-items: center;
  }

  @media (max-width: 639px) {
    .summary-row { font-size: 0.875rem; }
    .summary-row:not(:has(.summary-divider)) { display: none; }
  }

  .summary-divider {
    color: var(--fg-subtle);
  }

  .category-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
  }

  .category-chip {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 1rem;
    background: var(--card);
    border: 2px solid var(--border);
    border-radius: var(--radius-full);
    text-decoration: none;
    transition: all 0.15s ease;
  }

  .category-chip:hover {
    border-color: var(--primary);
    background: var(--primary-subtle);
    transform: translateY(-1px);
  }

  .category-chip-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 2rem;
    height: 2rem;
    background: var(--primary-subtle);
    border: 1.5px solid var(--primary);
    border-radius: var(--radius-md);
    color: var(--primary);
    flex-shrink: 0;
  }

  @keyframes search-page-spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
