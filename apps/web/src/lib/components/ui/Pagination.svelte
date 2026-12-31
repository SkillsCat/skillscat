<script lang="ts">
  /**
   * Pagination - Cute style pagination component
   * Features: page numbers, prev/next arrows, goto input
   */
  import { goto } from '$app/navigation';
  import { useI18n } from '$lib/i18n/runtime';
  import { HugeiconsIcon } from '$lib/components/ui/hugeicons';
  import { ArrowLeft01Icon, ArrowRight01Icon } from '@hugeicons/core-free-icons';

  interface Props {
    currentPage: number;
    totalPages: number;
    totalItems: number;
    itemsPerPage: number;
    baseUrl: string;
    maxCrawlablePage?: number;
    showRange?: boolean;
  }

  let {
    currentPage,
    totalPages,
    totalItems,
    itemsPerPage,
    baseUrl,
    maxCrawlablePage,
    showRange = true,
  }: Props = $props();

  let gotoInput = $state<HTMLInputElement>();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());

  // Generate page numbers to display (max 7 buttons with ellipsis)
  const pageNumbers = $derived.by(() => {
    const pages: (number | 'ellipsis')[] = [];

    if (totalPages <= 7) {
      // Show all pages if 7 or fewer
      for (let i = 1; i <= totalPages; i++) {
        pages.push(i);
      }
    } else {
      // Always show first page
      pages.push(1);

      if (currentPage <= 3) {
        // Near start: 1 2 3 4 5 ... last
        pages.push(2, 3, 4, 5, 'ellipsis', totalPages);
      } else if (currentPage >= totalPages - 2) {
        // Near end: 1 ... n-4 n-3 n-2 n-1 n
        pages.push('ellipsis', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages);
      } else {
        // Middle: 1 ... p-1 p p+1 ... last
        pages.push('ellipsis', currentPage - 1, currentPage, currentPage + 1, 'ellipsis', totalPages);
      }
    }

    return pages;
  });

  function getPageUrl(page: number): string {
    if (page === 1) {
      return baseUrl;
    }
    const separator = baseUrl.includes('?') ? '&' : '?';
    return `${baseUrl}${separator}page=${page}`;
  }

  function getPageRel(page: number): 'nofollow' | undefined {
    return maxCrawlablePage !== undefined && page > maxCrawlablePage
      ? 'nofollow'
      : undefined;
  }

  function handleGoto() {
    if (!gotoInput?.reportValidity()) return;
    const page = gotoInput.valueAsNumber;
    if (page !== currentPage) void goto(i18n.href(getPageUrl(page)));
    gotoInput.value = '';
  }

  function handleGotoKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      handleGoto();
    }
  }

  // Calculate showing range
  const startItem = $derived((currentPage - 1) * itemsPerPage + 1);
  const endItem = $derived(Math.min(currentPage * itemsPerPage, totalItems));
</script>

{#if totalPages > 1}
  <nav class="pagination" aria-label={messages.pagination.ariaLabel}>
    {#if showRange}
      <div class="pagination-info">
        {i18n.t(messages.pagination.showingRange, { start: startItem, end: endItem, total: totalItems })}
      </div>
    {/if}

    <div class="pagination-controls">
      <!-- Previous button -->
      {#if currentPage > 1}
        <a
          class="pagination-btn pagination-arrow"
          href={i18n.href(getPageUrl(currentPage - 1))}
          rel={getPageRel(currentPage - 1)}
          aria-label={messages.pagination.previousPage}
        >
          <HugeiconsIcon icon={ArrowLeft01Icon} size={18} strokeWidth={2} />
          <span class="hidden sm:inline">{messages.pagination.previousPage}</span>
        </a>
      {:else}
        <button
          type="button"
          class="pagination-btn pagination-arrow disabled"
          aria-label={messages.pagination.previousPage}
          disabled
        >
          <HugeiconsIcon icon={ArrowLeft01Icon} size={18} strokeWidth={2} />
          <span class="hidden sm:inline">{messages.pagination.previousPage}</span>
        </button>
      {/if}

      <!-- Page numbers -->
      <div class="pagination-pages">
        {#each pageNumbers as page}
          {#if page === 'ellipsis'}
            <span class="pagination-ellipsis">...</span>
          {:else if page === currentPage}
            <span
              class="pagination-btn pagination-page active"
              aria-current="page"
            >
              {page}
            </span>
          {:else}
            <a
              class="pagination-btn pagination-page"
              href={i18n.href(getPageUrl(page))}
              rel={getPageRel(page)}
              aria-label={i18n.t(messages.pagination.page, { page })}
            >
              {page}
            </a>
          {/if}
        {/each}
      </div>

      <!-- Next button -->
      {#if currentPage < totalPages}
        <a
          class="pagination-btn pagination-arrow"
          href={i18n.href(getPageUrl(currentPage + 1))}
          rel={getPageRel(currentPage + 1)}
          aria-label={messages.pagination.nextPage}
        >
          <span class="hidden sm:inline">{messages.pagination.nextPage}</span>
          <HugeiconsIcon icon={ArrowRight01Icon} size={18} strokeWidth={2} />
        </a>
      {:else}
        <button
          type="button"
          class="pagination-btn pagination-arrow disabled"
          aria-label={messages.pagination.nextPage}
          disabled
        >
          <span class="hidden sm:inline">{messages.pagination.nextPage}</span>
          <HugeiconsIcon icon={ArrowRight01Icon} size={18} strokeWidth={2} />
        </button>
      {/if}

      {#if totalPages > 3}
        <div class="pagination-goto">
          <input
            type="number" inputmode="numeric" required step="1"
            min="1"
            max={totalPages}
            placeholder={messages.pagination.gotoPlaceholder}
            bind:this={gotoInput}
            onkeydown={handleGotoKeydown}
            class="pagination-goto-input"
            aria-label={messages.pagination.gotoPage}
          />
          <button
            type="button" class="pagination-goto-btn"
            onclick={handleGoto}
            aria-label={messages.pagination.gotoAction}
          >
            {messages.pagination.gotoAction}
          </button>
        </div>
      {/if}
    </div>
  </nav>
{/if}

<style>
  .pagination {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1rem;
    margin-top: 2rem;
    padding-top: 1.5rem;
    border-top: 2px solid var(--border);
  }

  .pagination-info {
    font-size: 0.875rem;
    color: var(--fg-muted);
  }

  .pagination-controls {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    flex-wrap: wrap;
    justify-content: center;
  }

  .pagination-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.375rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.875rem;
    font-weight: 600;
    font-family: var(--font-button);
    color: var(--fg);
    background: var(--bg-subtle);
    border: 2px solid var(--border);
    border-radius: var(--radius-md);
    cursor: pointer;
    text-decoration: none;
    transition: all 0.15s ease;
    min-width: 2.75rem;
    min-height: 2.75rem;
  }

  .pagination-btn:hover:not(:disabled) {
    background: var(--bg-muted);
    border-color: var(--primary);
    color: var(--primary-text);
  }

  .pagination-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .pagination-btn.disabled {
    opacity: 0.4;
    cursor: not-allowed;
    pointer-events: none;
  }

  .pagination-arrow {
    padding: 0.5rem 1rem;
  }

  .pagination-page {
    min-width: 2.5rem;
    padding: 0.5rem;
  }

  .pagination-page.active {
    --btn-shadow-offset: 3px;
    --btn-shadow-color: oklch(50% 0.22 55);

    background: var(--primary);
    color: var(--on-orange);
    border-color: var(--primary);
    box-shadow: 0 var(--btn-shadow-offset) 0 0 var(--btn-shadow-color);
    transform: translateY(-1px);
  }

  :global(:root.dark) .pagination-page.active {
    --btn-shadow-color: oklch(40% 0.20 55);
  }

  .pagination-pages {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    align-items: center;
    gap: 0.25rem;
  }

  .pagination-ellipsis {
    padding: 0 0.5rem;
    color: var(--fg-muted);
    font-weight: 600;
  }

  .pagination-goto {
    display: flex;
    align-items: center;
    gap: 0.25rem;
    margin-left: 0.5rem;
  }

  .pagination-goto-input {
    width: 4.5rem;
    padding: 0.5rem 0.5rem;
    font-size: 0.875rem;
    font-family: var(--font-sans);
    color: var(--fg);
    background: var(--bg-subtle);
    border: 2px solid var(--border);
    border-radius: var(--radius-md);
    outline: none;
    text-align: center;
    min-height: 2.75rem;
    appearance: textfield;
    -moz-appearance: textfield;
  }

  .pagination-goto-input::-webkit-outer-spin-button,
  .pagination-goto-input::-webkit-inner-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }

  .pagination-goto-input:focus {
    border-color: var(--primary);
    box-shadow: 0 0 0 3px var(--primary-subtle);
  }

  .pagination-goto-input::placeholder {
    color: var(--fg-subtle);
  }

  .pagination-goto-btn {
    --btn-shadow-offset: 3px;
    --btn-shadow-color: oklch(50% 0.22 55);

    padding: 0.5rem 0.75rem;
    font-size: 0.875rem;
    font-weight: 600;
    font-family: var(--font-button);
    color: var(--on-orange);
    background: var(--primary);
    border: none;
    border-radius: var(--radius-md);
    cursor: pointer;
    box-shadow: 0 var(--btn-shadow-offset) 0 0 var(--btn-shadow-color);
    transition: all 0.1s ease;
    min-height: 2.75rem;
    min-width: 2.75rem;
  }

  .pagination-goto-btn:hover {
    --btn-shadow-offset: 4px;
    transform: translateY(-1px);
    background: var(--primary-hover);
  }

  .pagination-goto-btn:active {
    --btn-shadow-offset: 1px;
    transform: translateY(2px);
  }

  :global(:root.dark) .pagination-goto-btn {
    --btn-shadow-color: oklch(40% 0.20 55);
  }

  /* In compact settings columns, preserve previous/next and jump-to-page
     without forcing an overflowing row of page numbers. */
  @container (max-width: 30rem) {
    .pagination-arrow span { display: none; }
    .pagination-pages:has(:nth-child(4)) .pagination-page:not(.active),
    .pagination-ellipsis { display: none; }
  }

  /* Responsive */
  @media (max-width: 640px) {
    .pagination-controls {
      gap: 0.375rem;
    }

    .pagination-arrow {
      padding: 0.5rem;
    }

    .pagination-page {
      padding: 0.375rem;
      font-size: 0.8125rem;
    }

    .pagination-goto {
      margin-left: 0.25rem;
    }

    .pagination-goto-input { padding: 0.375rem; }
  }

  @media (any-pointer: coarse), (max-width: 48rem) {
    .pagination-goto-input { font-size: 1rem; }
  }
</style>
