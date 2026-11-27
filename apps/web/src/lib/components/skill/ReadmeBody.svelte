<script lang="ts">
  import type { ReadmeRemainder } from '$lib/types';

  let { html, remainder, loadingLabel, failureLabel, retryLabel, retry }: {
    html: string;
    remainder?: Promise<ReadmeRemainder>;
    loadingLabel: string;
    failureLabel: string;
    retryLabel: string;
    retry: () => void;
  } = $props();

  let settled = $state.raw<{ source: Promise<ReadmeRemainder>; value: ReadmeRemainder }>();
  const tail = $derived(settled && settled.source === remainder ? settled.value : undefined);

  $effect(() => {
    const source = remainder;
    settled = undefined;
    if (!source) return;
    let active = true;
    function finish(value: ReadmeRemainder) {
      if (active && source) settled = { source, value };
    }
    void source.then(finish, () => finish({ failed: true }));
    return () => { active = false; };
  });
</script>

{@html tail && 'replace' in tail ? tail.replace : html}
{#if tail && 'append' in tail}
  {@html tail.append}
{:else if remainder && !tail}
  <span class="text-sm text-fg-muted" role="status">{loadingLabel}</span>
{:else if tail && 'failed' in tail}
  <p role="status">{failureLabel}</p>
  <button type="button" class="text-primary underline" onclick={retry}>{retryLabel}</button>
{/if}
