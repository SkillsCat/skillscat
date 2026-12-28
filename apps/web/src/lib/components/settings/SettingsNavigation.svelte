<script lang="ts">
  import { page } from '$app/stores';
  import { HugeiconsIcon, type IconSvgElement } from '$lib/components/ui/hugeicons';
  import { useI18n } from '$lib/i18n/runtime';
  import { stripSeoLocale } from '$lib/seo/locale-path';

  interface Item {
    href: string;
    label: string;
    icon: IconSvgElement;
    exact?: boolean;
    badge?: boolean;
  }

  let { label, items, unread = 0, organization = false }: {
    label: string;
    items: Item[];
    unread?: number;
    organization?: boolean;
  } = $props();
  const i18n = useI18n();
  const pathname = $derived(stripSeoLocale($page.url.pathname));
</script>

<nav class="sidebar-nav" class:organization aria-label={label}>
  {#each items as item (item.href)}
    {@const active = pathname === item.href || (!item.exact && pathname.startsWith(item.href + '/'))}
    <a
      href={i18n.href(item.href)}
      class="nav-item"
      class:nav-item-active={active}
      aria-current={active ? 'page' : undefined}
    >
      <HugeiconsIcon icon={item.icon} size={18} />
      <span>{item.label}</span>
      {#if item.badge && unread > 0}
        <span class="nav-badge">{unread > 99 ? '99+' : unread}</span>
      {/if}
    </a>
  {/each}
</nav>

<style>
  .sidebar-nav {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.25rem;
  }

  .nav-item {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0.75rem 1rem;
    font-size: 0.9375rem;
    font-weight: 500;
    color: var(--muted-foreground);
    text-decoration: none;
    border-radius: var(--radius-md);
    overflow-wrap: anywhere;
    transition: background-color 0.15s ease, color 0.15s ease;
  }

  .nav-item :global(svg) { flex: none; }

  .nav-item:hover {
    color: var(--foreground);
    background: var(--muted);
  }

  .nav-item-active, .nav-item-active:hover {
    color: var(--primary-text);
    background: var(--primary-subtle);
  }

  .nav-badge {
    margin-inline-start: auto;
    min-width: 1.25rem;
    padding: 0 0.375rem;
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1.25rem;
    text-align: center;
    color: var(--on-orange);
    background: var(--primary);
    border-radius: var(--radius-full);
  }

  @media (max-width: 768px) {
    .sidebar-nav { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .organization { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    .nav-item {
      min-height: 2.75rem;
      font-size: 0.8125rem;
      line-height: 1.35;
      padding: 0.5rem;
      gap: 0.375rem;
    }
  }

  @media (max-width: 36rem) {
    .organization { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }

  @media (max-width: 30rem) {
    .sidebar-nav:not(.organization) { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
</style>
