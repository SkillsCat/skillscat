<script lang="ts">
  import { categoryGuide } from '$lib/seo/category-guide';
  import SearchBox from '$lib/components/layout/DeferredSearchBox.svelte';
  import SEO from '$lib/components/common/SEO.svelte';
  import Grid from '$lib/components/layout/Grid.svelte';
  import SkillCard from '$lib/components/skill/SkillCard.svelte';
  import EmptyState from '$lib/components/feedback/EmptyState.svelte';
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import type { Category } from '$lib/constants/categories';
  import { localizeCategory } from '$lib/i18n/categories';
  import { useI18n } from '$lib/i18n/runtime';
  import { matchesSkillCardDescription } from '$lib/text/skill-card-description';
  import type { SkillCardData } from '$lib/types';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import { buildOgImageUrl } from '$lib/seo/og';
  import {
    buildBreadcrumbListStructuredData,
    buildCollectionPageStructuredData,
    buildSkillListItemElements
  } from '$lib/seo/schema';
  import { MAX_INDEXABLE_COLLECTION_PAGE, SITE_URL } from '$lib/seo/constants';
  import {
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
    Search01Icon,
    Sad01Icon,
    AlertCircleIcon,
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
    GameboyIcon,
    Calculator01Icon,
    Tag01Icon
  } from '@hugeicons/core-free-icons';

  interface PaginationData {
    currentPage: number;
    totalPages: number;
    totalItems: number;
    itemsPerPage: number;
    baseUrl: string;
  }

  interface Props {
    data: {
      category: Category | null;
      skills: SkillCardData[];
      pagination: PaginationData | null;
      shouldIndex?: boolean;
      isDynamic: boolean;
    };
  }

  let { data }: Props = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());

  const guide = $derived(categoryGuide(data.category?.slug ?? '', i18n.locale()));
  let searchQuery = $state('');
  const displayCategory = $derived(
    data.category ? (data.isDynamic ? data.category : localizeCategory(data.category, i18n.locale())) : null
  );

  // Icon mapping for categories (same as Navbar and categories page)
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
    'auth': LockPasswordIcon,
    'caching': Loading01Icon,
    'data-processing': DatabaseExportIcon,
    'analytics': Analytics01Icon,
    'scraping': Search01Icon,
    'math': Calculator01Icon,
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
    'linting': CheckListIcon,
    'types': DocumentCodeIcon,
    'comments': MessageIcon,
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
    'game-dev': GameboyIcon,
    'productivity': SparklesIcon
  };

  // Get icon for category, use Tag01Icon for dynamic categories without predefined icon
  const getCategoryIcon = (slug: string, isDynamic: boolean) => {
    if (categoryIcons[slug]) {
      return categoryIcons[slug];
    }
    return isDynamic ? Tag01Icon : SparklesIcon;
  };

  const filteredSkills = $derived(
    searchQuery
      ? data.skills.filter(
          (s) =>
            s.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
            matchesSkillCardDescription(s.description, searchQuery)
        )
      : data.skills
  );

  // Calculate display counts
  const startItem = $derived(data.pagination ? (data.pagination.currentPage - 1) * data.pagination.itemsPerPage + 1 : 1);
  const endItem = $derived(data.pagination ? Math.min(data.pagination.currentPage * data.pagination.itemsPerPage, data.pagination.totalItems) : data.skills.length);
  const canonicalUrl = $derived(
    displayCategory
      ? `${SITE_URL}/category/${displayCategory.slug}${
          data.pagination && data.pagination.currentPage > 1 ? `?page=${data.pagination.currentPage}` : ''
        }`
      : `${SITE_URL}/categories`
  );
  const prevUrl = $derived(
    displayCategory && data.pagination && data.pagination.currentPage > 1
      ? `/category/${displayCategory.slug}${data.pagination.currentPage === 2 ? '' : `?page=${data.pagination.currentPage - 1}`}`
      : ''
  );
  const nextUrl = $derived(
    displayCategory && data.pagination && data.pagination.currentPage < Math.min(data.pagination.totalPages, MAX_INDEXABLE_COLLECTION_PAGE)
      ? `/category/${displayCategory.slug}?page=${data.pagination.currentPage + 1}`
      : ''
  );
  const categoryDescription = $derived(
    displayCategory
      ? i18n.t(messages.categories.categoryPageDescription, { description: displayCategory.description })
      : messages.categories.notFoundDescription
  );
  const ogImageUrl = $derived(
    displayCategory
      ? buildOgImageUrl({ type: 'category', slug: displayCategory.slug })
      : buildOgImageUrl({ type: 'page', slug: '404' })
  );
  const pageTitle = $derived(
    displayCategory
      ? `${displayCategory.name}${data.pagination && data.pagination.currentPage > 1 ? i18n.t(messages.common.pageSuffix, { page: data.pagination.currentPage }) : ''} - SkillsCat`
      : messages.categories.notFoundTitle
  );
  const skillListStartPosition = $derived(
    data.pagination ? (data.pagination.currentPage - 1) * data.pagination.itemsPerPage + 1 : 1
  );
  const categorySkillItemList = $derived(
    buildSkillListItemElements(data.skills, { startPosition: skillListStartPosition })
  );
  const categoryStructuredData = $derived(
    displayCategory && data.shouldIndex !== false && (data.pagination?.currentPage ?? 1) <= MAX_INDEXABLE_COLLECTION_PAGE
      ? [
          buildCollectionPageStructuredData({
            name: pageTitle,
            description: categoryDescription,
            url: canonicalUrl,
            numberOfItems: data.pagination?.totalItems ?? data.skills.length,
            itemListElement: categorySkillItemList,
          }),
          buildBreadcrumbListStructuredData([
            { name: messages.categories.breadcrumbHome, item: '/' },
            { name: messages.categories.breadcrumbCategories, item: '/categories' },
            { name: displayCategory.name, item: canonicalUrl },
          ]),
        ]
      : null
  );
</script>

{#if displayCategory}
  <SEO
    title={pageTitle}
    description={categoryDescription}
    url={canonicalUrl}
    {prevUrl}
    {nextUrl}
    image={ogImageUrl}
    imageAlt={i18n.t(messages.legal.categoryImageAlt, { name: displayCategory.name })}
    keywords={[`${displayCategory.name} skills`, 'ai agent skills', 'skillscat category']}
    noindex={data.shouldIndex === false || (data.pagination?.currentPage ?? 1) > MAX_INDEXABLE_COLLECTION_PAGE}
    robots={data.shouldIndex === false ? 'noindex, follow, noarchive' : ''}
    structuredData={categoryStructuredData}
  />
{:else}
  <SEO
    title={pageTitle}
    description={categoryDescription}
    image={ogImageUrl}
    imageAlt={messages.legal.categoryNotFoundImageAlt}
    noindex
    structuredData={null}
  />
{/if}

{#if displayCategory}
  <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-4 sm:pb-8 category-page-container">
    <!-- Breadcrumb -->
    <nav class="breadcrumbs mb-3 sm:mb-6 text-sm" aria-label={messages.categories.breadcrumbCategories}>
      <ol class="flex flex-wrap items-center gap-2 text-fg-muted">
        <li><a href={i18n.href('/')} class="hover:text-primary transition-colors">{messages.categories.breadcrumbHome}</a></li>
        <li aria-hidden="true">/</li>
        <li><a href={i18n.href('/categories')} class="hover:text-primary transition-colors">{messages.categories.breadcrumbCategories}</a></li>
        <li aria-hidden="true">/</li>
        <li class="text-fg font-medium" aria-current="page">{displayCategory.name}</li>
      </ol>
    </nav>

    <!-- Header -->
    <div class="category-header">
      <div class="category-title-row">
        <div class="category-icon-large" class:category-icon-dynamic={data.isDynamic}>
          <HugeiconsIcon
            icon={getCategoryIcon(displayCategory.slug, data.isDynamic)}
            size={32}
            strokeWidth={2}
          />
        </div>
        <div class="category-heading-content">
          <h1 class="category-heading">
            {displayCategory.name}
          </h1>
          {#if data.isDynamic}
            <span class="dynamic-badge">{messages.common.aiSuggested}</span>
          {/if}
        </div>
      </div>
      <p class="category-header-description">{displayCategory.description}</p>
    </div>

    {#if guide.text && (data.pagination?.currentPage ?? 1) === 1}
      <details class="category-guide text-sm text-fg-muted leading-relaxed">
        <summary>{messages.categories.guideTitle}</summary>
        <p>{guide.text}</p>
        <nav class="flex flex-wrap gap-x-4" aria-label={messages.categories.related}>
          {#each guide.related as category}
            <a href={i18n.href(`/category/${category.slug}`)}>{localizeCategory(category, i18n.locale()).name}</a>
          {/each}
        </nav>
      </details>
    {/if}

    {#if data.skills.length > 0}
      <!-- Search -->
      <div class="mb-4 sm:mb-8 max-w-md">
        <SearchBox
          placeholder={i18n.t(messages.categories.filterPlaceholder, { name: displayCategory.name })}
          bind:value={searchQuery}
          suggestionMode="skills"
          showHistory={false}
          suggestionCategory={displayCategory.slug}
        />
      </div>

      <!-- Results count -->
      <div class="mb-4 sm:mb-6 text-sm text-fg-muted">
        {#if searchQuery}
          {i18n.t(messages.lists.showingFilteredOnPage, { count: filteredSkills.length, pageCount: data.skills.length })}
        {:else if data.pagination}
          {i18n.t(messages.lists.showingRange, { start: startItem, end: endItem, total: data.pagination.totalItems })}
        {:else}
          {i18n.t(messages.lists.showingFiltered, { count: filteredSkills.length, total: data.skills.length })}
        {/if}
      </div>

      <!-- Skills Grid -->
      <Grid cols={3}>
        {#each filteredSkills as skill, i (skill.id)}
          <SkillCard {skill} githubLogin={skill.repoOwner} priority={i < 3} />
        {/each}
      </Grid>

      {#if filteredSkills.length === 0 && searchQuery}
        <EmptyState
          title={messages.common.noMatches}
          description={i18n.t(messages.common.noMatchesFor, { query: searchQuery })}
        >
          {#snippet icon()}
            <HugeiconsIcon icon={Search01Icon} size={40} strokeWidth={1.5} />
          {/snippet}
        </EmptyState>
      {/if}

      <!-- Pagination -->
      {#if data.pagination && !searchQuery}
        <Pagination
          currentPage={data.pagination.currentPage}
          totalPages={data.pagination.totalPages}
          totalItems={data.pagination.totalItems}
          itemsPerPage={data.pagination.itemsPerPage}
          baseUrl={data.pagination.baseUrl}
          maxCrawlablePage={MAX_INDEXABLE_COLLECTION_PAGE}
        />
      {/if}
    {:else}
      <EmptyState
        title={messages.categories.noSkillsYetTitle}
        description={messages.categories.noSkillsYetDescription}
        actionText={messages.categories.browseTrending}
        actionHref={i18n.href('/trending')}
      >
        {#snippet icon()}
          <HugeiconsIcon icon={Sad01Icon} size={40} strokeWidth={1.5} />
        {/snippet}
      </EmptyState>
    {/if}
  </div>
{:else}
  <!-- Not Found -->
  <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pb-4 sm:pb-8 category-page-container">
    <EmptyState
      title={messages.categories.notFoundHeading}
      description={messages.categories.notFoundDescription}
      actionText={messages.common.browseCategories}
      actionHref={i18n.href('/categories')}
    >
      {#snippet icon()}
        <HugeiconsIcon icon={AlertCircleIcon} size={40} strokeWidth={1.5} />
      {/snippet}
    </EmptyState>
  </div>
{/if}

<style>
  .category-page-container {
    padding-top: 0.25rem;
  }

  .category-guide {
    margin-bottom: 1rem;
    overflow-wrap: anywhere;
  }

  .breadcrumbs a, .category-guide a {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 2.75rem;
    min-height: 2.75rem;
  }

  .category-guide summary {
    width: fit-content;
    max-width: 100%;
    min-height: 2.75rem;
    padding-block: 0.625rem;
    font-weight: 600;
    cursor: pointer;
  }

  .category-guide a, .category-guide summary { color: var(--primary-text); }
  .category-guide a:hover, .category-guide summary:hover { text-decoration: underline; }
  .breadcrumbs { overflow-wrap: anywhere; }

  .category-header {
    margin-bottom: 0.75rem;
  }

  .category-header:has(+ .category-guide) { margin-bottom: 0.25rem; }

  .category-title-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin-bottom: 0.5rem;
  }

  .category-heading-content {
    min-width: 0;
    flex: 1;
  }

  .category-heading {
    margin: 0;
    font-size: clamp(1.5rem, 7vw, 2.125rem);
    line-height: 1.1;
    font-weight: 800;
    letter-spacing: -0.015em;
    color: var(--foreground);
    word-break: break-word;
  }

  .category-header-description {
    margin: 0;
    font-size: 0.9375rem;
    line-height: 1.5;
    color: var(--muted-foreground);
  }

  .category-icon-large {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 3rem;
    height: 3rem;
    background: var(--primary-subtle);
    border: 2px solid var(--primary);
    border-radius: var(--radius-lg);
    color: var(--primary);
    flex-shrink: 0;
  }

  .category-icon-large :global(svg) {
    width: 1.5rem;
    height: 1.5rem;
  }

  .category-icon-dynamic {
    background: var(--muted);
    border-color: var(--muted-foreground);
    color: var(--muted-foreground);
  }

  .dynamic-badge {
    display: inline-block;
    font-size: 0.625rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    padding: 0.125rem 0.5rem;
    background: var(--primary-subtle);
    color: var(--primary);
    border-radius: var(--radius-full);
    margin-top: 0.25rem;
  }

  @media (min-width: 640px) and (max-width: 1023px) {
    .category-page-container {
      padding-top: 0.5rem;
    }
  }

  @media (min-width: 1024px) {
    .category-page-container {
      padding-top: 1.25rem;
    }
  }

  @media (min-width: 640px) {
    .category-header {
      margin-bottom: 2rem;
    }

    .category-title-row {
      align-items: center;
      gap: 1rem;
      margin-bottom: 0.625rem;
    }

    .category-heading {
      font-size: clamp(2rem, 4vw, 2.5rem);
    }

    .category-header-description {
      font-size: 1rem;
    }

    .category-icon-large {
      width: 4rem;
      height: 4rem;
      border-width: 3px;
      border-radius: var(--radius-xl);
    }

    .category-icon-large :global(svg) {
      width: 2rem;
      height: 2rem;
    }
  }
</style>
