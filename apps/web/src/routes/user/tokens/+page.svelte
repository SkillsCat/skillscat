<script lang="ts">
  import type { PageData } from './$types';
  import TokenSettings from '$lib/components/settings/TokenSettings.svelte';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';

  let { data }: { data: PageData } = $props();
  const i18n = useI18n();
</script>

<svelte:head>
  <title>{getSettingsCopy(i18n.locale()).tokens.title} - {i18n.messages().settingsLayout.title} - SkillsCat</title>
</svelte:head>

<TokenSettings initialTokens={data.tokens} />
