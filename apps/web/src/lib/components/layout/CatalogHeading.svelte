<script lang="ts">
  import type { Snippet } from 'svelte';

  interface Props {
    title: string;
    description?: string;
    icon?: Snippet;
  }

  let { title, description, icon }: Props = $props();
</script>

<h1 class="page-title">
  {#if icon}
    <span class="page-title-icon" aria-hidden="true">{@render icon()}</span>
  {/if}
  {title}
</h1>
{#if description}
  <p class="hidden sm:block mt-2 text-fg-muted">{description}</p>
{/if}

<style>
  .page-title {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    font-size: 1.875rem;
    font-weight: 700;
    color: var(--fg);
    line-height: 1.25;
    overflow-wrap: anywhere;
  }

  @media (max-width: 639px) {
    .page-title { font-size: 1.5rem; gap: 0.625rem; }
  }

  @media (min-width: 768px) {
    .page-title {
      font-size: 2.25rem;
    }
  }

  .page-title-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 2.5rem;
    height: 2.5rem;
    background: var(--primary-subtle);
    border: 2px solid var(--primary);
    border-radius: var(--radius-lg);
    color: var(--primary);
    flex-shrink: 0;
  }

  @media (min-width: 640px) {
    .page-title-icon { width: 2.75rem; height: 2.75rem; }
  }

  @media (min-width: 768px) {
    .page-title-icon {
      width: 3rem;
      height: 3rem;
    }
  }

  .page-title-icon :global(svg) {
    width: 1.25rem;
    height: 1.25rem;
  }

  @media (min-width: 768px) {
    .page-title-icon :global(svg) {
      width: 1.5rem;
      height: 1.5rem;
    }
  }
</style>
