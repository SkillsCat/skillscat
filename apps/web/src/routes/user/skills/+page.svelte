<script lang="ts">
  import GithubIndexSettings from '$lib/components/settings/GithubIndexSettings.svelte';
  import CopyButton from '$lib/components/ui/CopyButton.svelte';
  import PagedSkills from '$lib/components/settings/PagedSkills.svelte';
  import SettingsSection from '$lib/components/settings/SettingsSection.svelte';
  import Tabs from '$lib/components/ui/Tabs.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';

  let { data, form } = $props();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
  const copy = $derived(getSettingsCopy(i18n.locale()));

  const pagination = $derived(data.pagination);
  const isSubmittedView = $derived(data.view === 'submitted');
  const isPrivateView = $derived(data.view === 'private');
  const isOwnedView = $derived(data.view === 'owned');
  const totalSubmitted = $derived(data.totalSubmitted as number);
  const sectionTitle = $derived(
    isPrivateView ? copy.userSkills.privateTitle
      : isSubmittedView ? copy.userSkills.indexedSectionTitle : copy.userSkills.sectionTitle
  );
  const sectionDescription = $derived(
    isPrivateView ? copy.userSkills.privateDescription
      : isSubmittedView ? copy.userSkills.indexedSectionDescription : copy.userSkills.sectionDescription
  );
  const emptyTitle = $derived(
    isPrivateView ? copy.userSkills.privateEmptyTitle
      : isSubmittedView ? copy.userSkills.indexedEmptyTitle : copy.userSkills.emptyTitle
  );
  const emptyDescription = $derived(
    isPrivateView ? copy.userSkills.privateEmptyDescription
      : isSubmittedView ? copy.userSkills.indexedEmptyDescription : copy.userSkills.emptyDescription
  );
  const emptyHint = $derived(isSubmittedView ? copy.userSkills.indexedEmptyHint : undefined);
  const viewTabs = $derived([
    {
      label: copy.userSkills.publishedTab,
      href: '/user/skills',
      active: isOwnedView,
    },
    {
      label: copy.userSkills.privateTab,
      href: '/user/skills?view=private',
      active: isPrivateView,
    },
    {
      label: copy.userSkills.indexedTab,
      href: '/user/skills?view=submitted',
      active: isSubmittedView,
      count: totalSubmitted,
    },
  ]);
</script>

<svelte:head>
  <title>{copy.userSkills.title} - {messages.settingsLayout.title} - SkillsCat</title>
</svelte:head>

<div class="skills-page">
  <div class="page-header">
    <div class="page-heading">
      <h1>{copy.userSkills.title}</h1>
      <p class="description">{copy.userSkills.description}</p>
    </div>
    <Tabs items={viewTabs} ariaLabel={copy.userSkills.viewSwitcherLabel} />
  </div>

  {#if isOwnedView && data.indexDefault}
    <GithubIndexSettings indexDefault={data.indexDefault} {form} />
  {/if}

  <!-- CLI Upload Hint (only show when no skills) -->
  {#if isOwnedView && pagination.totalItems === 0}
    <div class="cli-hint">
      <div class="cli-hint-icon">
        <svg class="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
          <path stroke-linecap="round" stroke-linejoin="round" d="M8 9l3 3-3 3m5 0h3M5 20h14a2 2 0 002-2V6a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
        </svg>
      </div>
      <div class="cli-hint-content">
        <p class="cli-hint-title">{copy.userSkills.cliHintTitle}</p>
        <p class="cli-hint-text">{copy.userSkills.cliHintText}</p>
        <div class="cli-command">
          <code>npx skillscat publish . --private</code>
          <CopyButton text="npx skillscat publish . --private" size="sm" />
        </div>
      </div>
    </div>
  {/if}

  {#if isPrivateView}
    <details class="library-help">
      <summary>{copy.userSkills.privateTitle}</summary>
      <p>{copy.userSkills.privateDescription}</p>
    </details>
  {/if}

  <SettingsSection title={sectionTitle} description={sectionDescription} mobileLayout="content">
    {#key data.view}
      <PagedSkills skills={data.skills} {pagination} view={data.view} query={data.query} {emptyTitle} {emptyDescription} {emptyHint} />
    {/key}
  </SettingsSection>
</div>

<style>
  .skills-page {
    max-width: 800px;
    min-width: 0;
    container-type: inline-size;
  }

  .page-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 1rem;
    margin-bottom: 1.5rem;
  }

  .page-heading {
    flex: 1;
    min-width: 0;
  }

  h1 {
    font-size: 1.75rem;
    font-weight: 700;
    margin: 0 0 0.25rem;
  }

  .description {
    color: var(--muted-foreground);
    font-size: 0.9375rem;
  }

  /* CLI Hint */
  .cli-hint {
    display: flex;
    gap: 1rem;
    padding: 1rem 1.25rem;
    background: var(--primary-subtle);
    border: 2px solid var(--primary);
    border-radius: var(--radius-lg);
    margin-bottom: 1.5rem;
  }

  .cli-hint-icon {
    display: flex;
    align-items: flex-start;
    padding-top: 0.125rem;
    color: var(--primary);
    flex-shrink: 0;
  }

  .cli-hint-content {
    flex: 1;
    min-width: 0;
  }

  .cli-hint-title {
    font-weight: 600;
    color: var(--foreground);
    margin-bottom: 0.25rem;
  }

  .cli-hint-text {
    font-size: 0.875rem;
    color: var(--muted-foreground);
    margin-bottom: 0.75rem;
  }

  .cli-command {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem 0.75rem;
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    width: fit-content;
  }

  .cli-command :global(.copy-button) {
    min-height: 2.75rem;
    min-width: 2.75rem;
  }

  .cli-command code {
    font-family: var(--font-mono);
    font-size: 0.8125rem;
    color: var(--foreground);
  }

  @container (max-width: 44rem) {
    .page-header {
      flex-direction: column;
      align-items: stretch;
    }

    .page-header :global(.tabs) {
      width: 100%;
      flex-wrap: wrap;
      gap: 0.5rem;
    }

    .page-header :global(.tab) {
      min-width: 0;
      min-height: 2.75rem;
      font-size: 0.875rem;
      padding-inline: 0.5rem;
      flex: 1 1 auto;
      white-space: normal;
      line-height: 1.25;
    }

    h1 {
      font-size: 1.375rem;
    }
  }

  .library-help { display: none; }

  @media (max-width: 640px) {
    .description { display: none; }
    .page-header { gap: 0.75rem; margin-bottom: 1rem; }
    .library-help {
      display: block;
      margin: -0.5rem 0 0.5rem;
      font-size: 0.875rem;
      color: var(--muted-foreground);
    }
    .library-help summary {
      cursor: pointer;
      min-height: 2.75rem;
      padding-block: 0.6875rem;
      font-weight: 600;
      color: var(--primary-text);
      overflow-wrap: anywhere;
    }
    .library-help p { margin-bottom: 1rem; }
  }

  @media (max-width: 768px) {
    .cli-hint {
      display: none;
    }
  }
</style>
