<script lang="ts">
  import { goto, invalidateAll } from '$app/navigation';
  import { MediaQuery } from 'svelte/reactivity';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import type { SettingsSkill } from '$lib/types';
  import SkillsList from './SkillsList.svelte';
  import ConfirmDialog from '$lib/components/ui/ConfirmDialog.svelte';
  import Pagination from '$lib/components/ui/Pagination.svelte';
  import Button from '$lib/components/ui/Button.svelte';

  interface Props {
    skills: SettingsSkill[];
    pagination: {
      baseUrl: string;
      currentPage: number;
      totalPages: number;
      totalItems: number;
      itemsPerPage: number;
    };
    orgSlug?: string;
    query?: string;
    view?: 'owned' | 'private' | 'submitted';
    emptyTitle: string;
    emptyDescription: string;
    emptyHint?: string;
  }

  let { skills, pagination, orgSlug, view, query = '', emptyTitle, emptyDescription, emptyHint }: Props = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));
  const searchable = $derived(!!orgSlug || view === 'private');
  const searchLabel = $derived(orgSlug ? copy.skillsList.orgSearch : copy.skillsList.privateSearch);
  const searchPath = $derived(orgSlug ? `/org/${orgSlug}/settings/skills` : '/user/skills');
  const mobile = new MediaQuery('(max-width: 768px)', false);
  let extra = $state<SettingsSkill[]>([]);
  let current = $state(0);
  let more = $state(false);
  let loading = $state(false);
  let failed = $state(false);
  let sentinel = $state<HTMLDivElement>();
  let request: AbortController | null = null;

  // Keep the server-rendered page as the source of truth. Navigation or
  // invalidation drops any pages fetched under the previous permissions.
  $effect(() => {
    current = pagination.currentPage;
    more = pagination.currentPage < pagination.totalPages;
    extra = [];
    loading = failed = false;
    return () => {
      request?.abort();
      request = null;
    };
  });

  $effect(() => {
    if (!sentinel || !mobile.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries[0]?.isIntersecting && !failed) void loadMore();
    }, { rootMargin: '200px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  });

  async function loadMore() {
    if (loading || !more) return;
    const controller = new AbortController();
    request = controller;
    loading = true;
    failed = false;
    try {
      const next = current + 1;
      const params = new URLSearchParams({ page: String(next), limit: String(pagination.itemsPerPage) });
      if (view) params.set('view', view);
      if (orgSlug) params.set('view', 'settings');
      if (searchable && query) params.set('q', query);
      const path = orgSlug ? `/api/orgs/${encodeURIComponent(orgSlug)}/skills` : '/api/user/skills';
      const response = await fetch(`${path}?${params}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
        cache: 'no-store',
      });
      if (orgSlug && [401, 403, 404].includes(response.status) && !controller.signal.aborted) {
        await invalidateAll();
        return;
      }
      if (!response.ok) throw new Error();
      const data = await response.json() as { skills: SettingsSkill[]; totalPages: number };
      if (controller.signal.aborted) return;
      const seen = new Set([...skills, ...extra].map(skill => skill.id));
      extra = [...extra, ...data.skills.filter(skill => !seen.has(skill.id))];
      current = next;
      more = next < data.totalPages;
    } catch {
      if (!controller.signal.aborted) failed = true;
    } finally {
      if (request === controller) {
        loading = false;
        request = null;
      }
    }
  }

  let target = $state<SettingsSkill | null>(null);
  let removing = $state(false);
  let removeError = $state('');

  function selectUnpublish(skill: SettingsSkill) {
    removeError = '';
    target = skill;
  }

  async function refresh() {
    if (skills.length === 1 && pagination.currentPage > 1) {
      await goto(i18n.href(pagination.baseUrl), { invalidateAll: true });
    } else {
      await invalidateAll();
    }
  }

  async function unpublish() {
    if (!target || removing) return;
    removing = true;
    removeError = '';
    try {
      const response = await fetch(`/api/skills/${encodeURIComponent(target.slug)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) throw new Error();
      target = null;
      await refresh();
    } catch {
      removeError = target ? copy.userSkills.unpublishFailed : copy.skillManage.refreshFailed;
    } finally {
      removing = false;
    }
  }
</script>

{#if !target && removeError}<p role="alert">{removeError}</p>{/if}
{#if searchable && (query || pagination.totalItems)}
  <form class="library-search" method="GET" role="search" action={i18n.href(searchPath)}
    aria-label={searchLabel} data-sveltekit-keepfocus data-sveltekit-noscroll>
    {#if !orgSlug}<input type="hidden" name="view" value="private" />{/if}
    {#key query}
      <input type="search" name="q" value={query} maxlength="120" autocomplete="off"
        enterkeyhint="search" aria-label={searchLabel} placeholder={orgSlug ? copy.skillsList.orgSearchPlaceholder : copy.skillsList.privateSearchPlaceholder} />
    {/key}
    <Button variant="outline" type="submit">{messages.searchPage.title}</Button>
  </form>
  <div class="search-feedback">
    <span role="status">{query ? i18n.t(copy.skillsList.countSummary, {
      shown: skills.length + (mobile.current ? extra.length : 0),
      total: pagination.totalItems,
    }) : ''}</span>
    {#if query}
      <a href={i18n.href(orgSlug ? searchPath : '/user/skills?view=private')}>{messages.searchBox.clearSearch}</a>
    {/if}
  </div>
{/if}
{#if query && !pagination.totalItems}
  <p class="no-matches">{i18n.t(copy.skillsList.noMatches, { query })}</p>
{:else}
  <SkillsList
    skills={mobile.current ? [...skills, ...extra] : skills}
    organization={!!orgSlug}
    localFilter={!searchable}
    layout={orgSlug ? 'list' : 'grid'}
    {emptyTitle}
    {emptyDescription}
    {emptyHint}
    onUnpublish={view === 'submitted' || view === 'private' ? undefined : selectUnpublish}
    onSkillUpdated={view === 'submitted' ? undefined : view === 'private' ? refresh : invalidateAll}
  />
{/if}

{#if !mobile.current && pagination.totalPages > 1}
  <Pagination {...pagination} />
{:else if mobile.current && more}
  <div class="more" bind:this={sentinel}>
    {#if failed}<p role="alert">{copy.skillsList.loadMoreFailed}</p>{/if}
    <Button variant="outline" onclick={loadMore} disabled={loading}>
      {failed ? copy.skillsList.retry : loading ? copy.skillsList.loading : messages.pagination.nextPage}
    </Button>
  </div>
{/if}

<ConfirmDialog
  open={!!target}
  title={copy.userSkills.unpublishTitle}
  description={target ? i18n.t(copy.userSkills.unpublishDescription, { name: target.name }) : ''}
  error={removeError}
  confirmText={copy.userSkills.unpublishConfirm}
  cancelText={messages.common.cancel}
  loading={removing}
  onConfirm={unpublish}
  onCancel={() => { target = null; removeError = ''; }}
/>

<style>
  .library-search {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 0.5rem;
    margin-bottom: 1rem;
  }

  .library-search input[type="search"] {
    min-width: 0;
    font-size: 1rem;
    padding: 0.625rem;
    background: var(--background);
    color: var(--foreground);
    border: 2px solid var(--border);
    border-radius: var(--radius-lg);
    box-shadow: 0 3px 0 var(--border);
  }

  .library-search input::placeholder { color: var(--muted-foreground); opacity: 1; }
  .library-search :global(button) { min-height: 2.75rem; padding-inline: 0.875rem; }
  .library-search :global(:focus-visible), .search-feedback a:focus-visible {
    outline: 2px solid var(--foreground);
    outline-offset: 2px;
  }

  .search-feedback {
    display: flex;
    justify-content: space-between;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.875rem;
  }

  .search-feedback a {
    text-decoration: underline;
    text-underline-offset: 0.2em;
    color: var(--primary-text);
    min-height: 2.75rem;
    padding: 0.625rem 0;
  }

  .search-feedback:has(a) { margin-bottom: 0.75rem; }
  .no-matches { overflow-wrap: anywhere; }
  .more { padding-top: 1.25rem; text-align: center; }
  [role="alert"] { color: var(--destructive-text); margin-bottom: 0.75rem; }
</style>
