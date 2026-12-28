<script lang="ts">
  import { untrack } from 'svelte';
  import Modal from '$lib/components/ui/Modal.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import { toast } from '$lib/components/ui/toast-store';
  import { useI18n } from '$lib/i18n/runtime';
  import { getSettingsCopy } from '$lib/i18n/settings';
  import type { SettingsSkill } from '$lib/types';

  interface Props {
    skill: SettingsSkill;
    onClose: () => void;
    onSaved: () => void | Promise<void>;
  }

  let { skill, onClose, onSaved }: Props = $props();
  const i18n = useI18n();
  const copy = $derived(getSettingsCopy(i18n.locale()).skillManage);
  const id = $props.id();
  // Keep the draft and its revision together even if the list is invalidated.
  const initial = untrack(() => skill.description ?? '');
  let draft = $state(initial);
  let busy = $state(false);
  let conflict = $state(false);
  let message = $state('');
  const unchanged = $derived(!draft.trim() || draft.trim() === initial.trim());

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy || conflict || unchanged) return;
    busy = true;
    message = '';
    try {
      const result = await fetch('/api/user/skills', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skillId: skill.id, updatedAt: skill.updatedAt, description: draft.trim() }),
        signal: AbortSignal.timeout(20_000),
      });
      if ([401, 403, 409].includes(result.status)) {
        conflict = true;
        message = copy.descriptionConflict;
        return;
      }
      if (!result.ok) throw new Error();
      const data = await result.json() as { success?: boolean };
      if (data?.success !== true) throw new Error();
    } catch {
      message = copy.descriptionFailed;
      return;
    } finally {
      busy = false;
    }

    onClose();
    try {
      await onSaved();
      toast(copy.descriptionSaved);
    } catch {
      toast(copy.refreshFailed, 'warning');
    }
  }
</script>

<Modal titleId={id} {onClose} {busy}>
  <header>
    <div>
      <h1 {id}>{copy.editDescription}</h1>
      <p>{skill.name}</p>
    </div>
    <form method="dialog">
      <Button variant="ghost" type="submit" disabled={busy}>{copy.close}</Button>
    </form>
  </header>
  <form method="post" action="/api/user/skills" onsubmit={save}>
    <label for="{id}-description">{copy.descriptionLabel}</label>
    <textarea id="{id}-description" name="description" required maxlength="1000" rows="5"
      aria-describedby="{id}-hint" autocapitalize="sentences" autocomplete="off"
      readonly={busy} bind:value={draft}></textarea>
    <p id="{id}-hint">{copy.descriptionHint}</p>
    {#if message}<p role="alert">{message}</p>{/if}
    <Button type="submit" variant="cute" disabled={busy || conflict || unchanged}>
      {busy ? copy.visibilityUpdating : copy.saveDescription}
    </Button>
  </form>
</Modal>

<style>
  header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 1rem;
    margin-bottom: 1.25rem;
  }

  header form { flex-shrink: 0; }
  h1 { font-size: 1.25rem; font-weight: 700; }
  label { display: block; font-weight: 600; font-size: 0.9375rem; }
  p { color: var(--muted-foreground); font-size: 0.875rem; margin-top: 0.375rem; }
  form > p { margin-bottom: 1rem; }
  [role="alert"] { color: var(--foreground); font-weight: 600; }

  textarea {
    display: block;
    resize: vertical;
    width: 100%;
    min-height: 6rem;
    padding: 0.75rem;
    margin-top: 0.5rem;
    border-radius: var(--radius-md);
    border: 2px solid var(--border);
    background: var(--background);
    color: var(--foreground);
    font-size: 1rem;
    line-height: 1.5;
  }
</style>
