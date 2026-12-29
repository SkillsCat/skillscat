<script lang="ts">
  import CatalogHeading from '$lib/components/layout/CatalogHeading.svelte';
  import Grid from '$lib/components/layout/Grid.svelte';
  import SkillCard from '$lib/components/skill/SkillCard.svelte';
  import EmptyState from '$lib/components/feedback/EmptyState.svelte';
  import { afterNavigate } from '$app/navigation';
  import Input from '$lib/components/ui/Input.svelte';
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import { SecurityLockIcon, Search01Icon, Bookmark02Icon, Cancel01Icon } from '@hugeicons/core-free-icons';
  import { matchesSkillCardDescription } from '$lib/text/skill-card-description';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));

  let filterContainer = $state<HTMLDivElement>();
  let searchQuery = $state('');
  const query = $derived(searchQuery.trim());
  const favorites = $derived(data.favorites ?? []);
  const filterLabel = $derived(
    (data.pagination?.totalPages ?? 0) > 1 ? copy.bookmarks.filterPage : copy.bookmarks.filterPlaceholder
  );
  afterNavigate(() => { searchQuery = ''; });

  function clearFilter() {
    searchQuery = '';
    filterContainer?.querySelector('input')?.focus();
  }

  let showLoginDialog = $state(false);
  let LoginDialogComponent = $state<typeof import('$lib/components/dialog/LoginDialog.svelte').default | null>(null);

  async function openLoginDialog(): Promise<void> {
    if (!LoginDialogComponent) {
      try {
        const module = await import('$lib/components/dialog/LoginDialog.svelte');
        LoginDialogComponent = module.default;
      } catch (error) {
        console.error('Failed to load login dialog:', error);
        return;
      }
    }

    showLoginDialog = true;
  }

  const filteredBookmarks = $derived(
    query
      ? favorites.filter(
          (s) =>
            s.name.toLowerCase().includes(query.toLowerCase()) ||
            matchesSkillCardDescription(s.description, query)
        )
      : favorites
  );
</script>

<svelte:head>
  <title>{copy.bookmarks.title} - SkillsCat</title>
  <meta name="description" content={copy.bookmarks.description} />
  <link rel="canonical" href="https://skills.cat/bookmarks" />
  <meta name="robots" content="noindex, nofollow" />
</svelte:head>

<div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 sm:py-8">
  <!-- Header -->
  <div class="mb-4 sm:mb-8">
    <CatalogHeading title={copy.bookmarks.title} description={copy.bookmarks.description}>
      {#snippet icon()}
        <HugeiconsIcon icon={Bookmark02Icon} strokeWidth={2} />
      {/snippet}
    </CatalogHeading>
  </div>

  {#if !data.isAuthenticated}
    <EmptyState
      title={copy.bookmarks.signInTitle}
      compactOnMobile
      description={copy.bookmarks.signInDescription}
      actionText={messages.common.signIn}
      actionOnClick={() => void openLoginDialog()}
    >
      {#snippet icon()}
        <HugeiconsIcon icon={SecurityLockIcon} size={40} strokeWidth={1.5} />
      {/snippet}
    </EmptyState>
  {:else if favorites.length > 0 && data.pagination}
    <!-- Private filters must stay out of URLs, shared suggestions and search history. -->
    <div class="bookmark-filter mb-4 sm:mb-5 max-w-md" bind:this={filterContainer}>
      <Input
        type="search"
        icon="search"
        autocomplete="off"
        spellcheck={false}
        aria-label={filterLabel}
        placeholder={filterLabel}
        bind:value={searchQuery}
        onkeydown={(event) => {
          if (event.key === 'Escape' && !event.isComposing) clearFilter();
        }}
      />
      {#if searchQuery}
        <button type="button" class="clear-filter" aria-label={messages.searchBox.clearSearch} onclick={clearFilter}>
          <HugeiconsIcon icon={Cancel01Icon} size={18} strokeWidth={2} />
        </button>
      {/if}
    </div>

    <div
      class="mb-4 sm:mb-6 text-sm text-fg-muted"
      class:quiet={!query && data.pagination.totalPages === 1}
      role="status"
      aria-atomic="true"
    >
      {i18n.t(data.pagination.totalPages > 1 ? copy.bookmarks.pageSummary : copy.bookmarks.countSummary, {
        shown: filteredBookmarks.length,
        total: data.pagination.totalItems,
        page: data.pagination.currentPage,
        pages: data.pagination.totalPages,
      })}
    </div>

    <!-- Bookmarks Grid -->
    <Grid cols={3}>
      {#each filteredBookmarks as skill (skill.id)}
        <SkillCard {skill} />
      {/each}
    </Grid>

    {#if filteredBookmarks.length === 0 && query}
      <EmptyState
        title={messages.common.noMatches}
        description={i18n.t(messages.common.noMatchesFor, { query })}
      >
        {#snippet icon()}
          <HugeiconsIcon icon={Search01Icon} size={40} strokeWidth={1.5} />
        {/snippet}
      </EmptyState>
    {/if}

    <Pagination {...data.pagination} baseUrl="/bookmarks" showRange={!query} />
  {:else}
    <EmptyState
      title={copy.bookmarks.emptyTitle}
      description={copy.bookmarks.emptyDescription}
      actionText={messages.common.browseSkills}
      actionHref="/trending"
    >
      {#snippet icon()}
        <HugeiconsIcon icon={Bookmark02Icon} size={40} strokeWidth={1.5} />
      {/snippet}
    </EmptyState>
  {/if}
</div>

{#if LoginDialogComponent}
  <LoginDialogComponent
    isOpen={showLoginDialog}
    onClose={() => (showLoginDialog = false)}
  />
{/if}

<style>
  @media (max-width: 639px) {
    /* Keep the live region mounted while the filter is cleared. */
    .quiet {
      position: absolute;
      width: 1px;
      height: 1px;
      margin: 0;
      clip-path: inset(50%);
      overflow: hidden;
      white-space: nowrap;
    }
  }

  .bookmark-filter {
    position: relative;
  }

  .bookmark-filter :global(input) {
    font-size: 1rem;
    padding-inline-end: 3.25rem;
  }

  .bookmark-filter :global(input::-webkit-search-cancel-button) {
    display: none;
  }

  .clear-filter {
    position: absolute;
    inset-inline-end: 0.25rem;
    top: 50%;
    transform: translateY(-50%);
    display: grid;
    place-items: center;
    width: 2.75rem;
    height: 2.75rem;
    border-radius: var(--radius-md);
    color: var(--fg-muted);
    cursor: pointer;
  }

  .clear-filter:hover {
    color: var(--fg);
    background: var(--primary-subtle);
  }

  .clear-filter:focus-visible,
  .bookmark-filter :global(input:focus-visible) {
    outline: 2px solid var(--fg);
    outline-offset: 3px;
  }
</style>
