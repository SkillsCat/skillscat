<script lang="ts">
  /**
   * ConfirmDialog - Reusable confirmation dialog component
   */
  import Modal from './Modal.svelte';
  import Button from '$lib/components/ui/Button.svelte';
  import { useI18n } from '$lib/i18n/runtime';

  interface Props {
    open: boolean;
    title: string;
    description: string;
    confirmText?: string;
    cancelText?: string;
    onConfirm: () => void;
    onCancel: () => void;
    danger?: boolean;
    loading?: boolean;
    error?: string;
  }

  let {
    open,
    title,
    description,
    confirmText = '',
    cancelText = '',
    onConfirm,
    onCancel,
    danger = true,
    loading = false,
    error = '',
  }: Props = $props();
  const titleId = $props.id();
  const i18n = useI18n();
  const messages = $derived(i18n.messages());
</script>

{#if open}
  <Modal compact {titleId} busy={loading} onClose={onCancel}>
    <h1 id={titleId}>{title}</h1>
    <p class="dialog-description">{description}</p>
    {#if error}
      <p role="alert">{error}</p>
    {/if}
    <div class="dialog-actions">
      <form method="dialog">
        <Button type="submit" variant="ghost" disabled={loading}>
          {cancelText || messages.common.cancel}
        </Button>
      </form>
      <Button variant={danger ? 'danger' : 'cute'} onclick={onConfirm} disabled={loading}>
        {loading ? messages.common.processing : confirmText || messages.common.confirm}
      </Button>
    </div>
  </Modal>
{/if}

<style>
  h1 {
    font-size: 1.25rem;
    font-weight: 600;
    margin-bottom: 0.75rem;
  }

  [role='alert'] {
    color: var(--destructive-text);
    margin-bottom: 1rem;
  }

  .dialog-description {
    font-size: 0.9375rem;
    color: var(--muted-foreground);
    margin-bottom: 1.5rem;
    line-height: 1.5;
    text-align: left;
  }

  .dialog-actions {
    display: flex;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
</style>
