<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    title: string;
    description?: string;
    danger?: boolean;
    // Lists can drop the outer card when their children are already cards.
    mobileLayout?: 'card' | 'group' | 'content';
    children: Snippet;
    actions?: Snippet;
  }

  let {
    title,
    description,
    danger = false,
    mobileLayout = 'card',
    children,
    actions,
  }: Props = $props();
</script>

<section class="section" class:danger class:flat={mobileLayout !== 'card'} class:content-only={mobileLayout === 'content'}>
  <div class="section-header">
    <div class="section-title-group">
      <h2>{title}</h2>
      {#if description}
        <p class="section-description">{description}</p>
      {/if}
    </div>
    {#if actions}
      <div class="section-actions">
        {@render actions()}
      </div>
    {/if}
  </div>
  <div class="section-content">
    {@render children()}
  </div>
</section>

<style>
  .section {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 1.5rem;
    margin-bottom: 1.5rem;
  }

  .section.danger {
    border-color: rgba(239, 68, 68, 0.3);
  }

  .section.danger h2 {
    color: var(--destructive-text);
  }

  .section-header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 1rem;
    margin-bottom: 1rem;
  }

  .section-title-group {
    flex: 1;
    min-width: 0;
  }

  h2 {
    font-size: 1.125rem;
    font-weight: 600;
    margin-bottom: 0.25rem;
    color: var(--foreground);
  }

  .section-description {
    color: var(--muted-foreground);
    font-size: 0.875rem;
    margin: 0;
  }

  .section-actions {
    flex-shrink: 0;
  }

  @media (max-width: 640px) {
    .section {
      padding: 1rem;
    }

    .section-header {
      flex-direction: column;
      align-items: stretch;
    }

    .flat {
      padding: 0;
      background: transparent;
      border: 0;
      margin-bottom: 1rem;
    }

    .flat .section-header { margin-bottom: 0.625rem; }
    .flat .section-description { display: none; }
    .flat h2 { font-size: 1rem; margin-bottom: 0; }

    /* Keep the heading in the document outline even when a tab already names it. */
    .content-only .section-title-group {
      position: absolute;
      width: 1px;
      height: 1px;
      overflow: hidden;
      clip-path: inset(50%);
      white-space: nowrap;
    }

    .content-only .section-header:not(:has(.section-actions)) { margin: 0; }
  }
</style>
