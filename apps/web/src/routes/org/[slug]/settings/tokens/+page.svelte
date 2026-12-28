<script lang="ts">
  import type { PageData } from './$types';
  import TokenSettings from '$lib/components/settings/TokenSettings.svelte';

  let { data }: { data: PageData } = $props();
</script>

{#key data.settingsOrg.id}
  <TokenSettings initialTokens={data.tokens} organization={data.settingsOrg.slug} />
{/key}
