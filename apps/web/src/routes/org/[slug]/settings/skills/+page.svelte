<script lang="ts">
  import { page } from '$app/stores';
  import CopyButton from '$lib/components/ui/CopyButton.svelte';
  import PagedSkills from '$lib/components/settings/PagedSkills.svelte';
  import SettingsSection from '$lib/components/settings/SettingsSection.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import GithubIndexSettings from '$lib/components/settings/GithubIndexSettings.svelte';

  let { data, form } = $props();
  const i18n = useI18n();
  const copy = $derived(getSettingsCopy(i18n.locale()));
  const slug = $derived($page.params.slug);
  const command = $derived(`npx skillscat publish ./my-skill --org ${slug} --private`);
</script>

<div class="skills-page">
  <div class="page-header">
    <h1>{copy.orgSkills.title}</h1>
    <p class="description">{copy.orgSkills.description}</p>
  </div>

  {#if data.indexDefault}
    <GithubIndexSettings indexDefault={data.indexDefault} {form} />
  {/if}

  {#if !data.query}
    <details class="cli-hint" open={data.totalItems === 0}>
      <summary>{copy.orgSkills.cliHintTitle}</summary>
      <p class="cli-hint-text">{copy.orgSkills.cliHintText}</p>
      <div class="cli-command">
        <code>npx skillscat publish ./my-skill <span>--org</span> {slug} <span>--private</span></code>
        <CopyButton text={command} size="sm" />
      </div>
    </details>
  {/if}

  <SettingsSection mobileLayout="content" title={copy.orgSkills.sectionTitle} description={copy.orgSkills.sectionDescription}>
    {#key slug}
      <PagedSkills
        skills={data.skills}
        orgSlug={slug}
        query={data.query}
        pagination={{
          baseUrl: data.baseUrl,
          currentPage: data.currentPage,
          totalPages: data.totalPages,
          totalItems: data.totalItems,
          itemsPerPage: data.itemsPerPage,
        }}
        emptyTitle={copy.orgSkills.emptyTitle}
        emptyDescription={copy.orgSkills.emptyDescription}
      />
    {/key}
  </SettingsSection>
</div>

<style>
  .skills-page {
    max-width: 800px;
  }

  .page-header {
    margin-bottom: 2rem;
  }

  h1 {
    font-size: 1.75rem;
    font-weight: 700;
    margin-bottom: 0.25rem;
  }

  .description {
    color: var(--muted-foreground);
    font-size: 0.9375rem;
  }

  /* CLI Hint */
  .cli-hint {
    padding: 0 1rem;
    background: var(--primary-subtle);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    margin-bottom: 1.5rem;
  }

  .cli-hint[open] { padding-bottom: 1rem; }

  summary {
    cursor: pointer;
    padding-block: 0.75rem;
    min-height: 44px;
    font-weight: 600;
    color: var(--foreground);
  }

  summary::marker { color: var(--primary-text); }

  .cli-command :global(button) {
    min-height: 44px;
    min-width: 44px;
  }

  .cli-hint-text {
    font-size: 0.875rem;
    color: var(--muted-foreground);
    margin-bottom: 0.75rem;
  }

  .cli-command span { white-space: nowrap; }

  .cli-command code {
    min-width: 0;
    overflow-wrap: anywhere;
    font-family: var(--font-mono);
    font-size: 0.8125rem;
    color: var(--foreground);
  }

  .cli-command {
    max-width: 100%;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.5rem 0.75rem;
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    width: fit-content;
  }


  @media (max-width: 640px) {
    .page-header, .cli-hint { margin-bottom: 1rem; }
    .description, .cli-hint-text { display: none; }

    .cli-command { margin-top: 0.5rem; }

    h1 {
      font-size: 1.375rem;
    }
  }

  @media (max-width: 480px) {
    .cli-hint { padding-inline: 0.875rem; }
    .cli-command { padding: 0.5rem; gap: 0.375rem; }
  }
</style>
