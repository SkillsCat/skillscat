<script module lang="ts">
  // WebKit does not focus a button on pointer activation. Give showModal()
  // the same return target for pointer and keyboard users, without scrolling.
  export function dialogTrigger(open: () => void) {
    return (event: MouseEvent) => {
      if (event.currentTarget instanceof HTMLElement) {
        event.currentTarget.focus({ preventScroll: true });
      }
      open();
    };
  }
</script>

<script lang="ts">
  import { onMount, type Snippet } from 'svelte';

  interface Props {
    titleId: string;
    onClose: () => void;
    children: Snippet;
    busy?: boolean;
    compact?: boolean;
  }

  let { titleId, onClose, children, busy = false, compact = false }: Props = $props();
  let dialog: HTMLDialogElement;

  onMount(() => {
    const element = dialog;
    const trigger = document.activeElement;
    // A long confirmation can opt into starting at its heading. Let the
    // browser focus it instead of opening a keyboard over the warning.
    const title = document.getElementById(titleId);
    if (title?.hasAttribute('tabindex') && element.contains(title)) title.autofocus = true;
    const closed = () => onClose();
    element.addEventListener('close', closed);
    element.showModal();
    if (title?.autofocus && element.contains(title) && title !== document.activeElement) {
      title.focus();
    }

    // Older browsers support showModal and Escape but lack light dismiss.
    // Both ends must be on the backdrop, including for text-selection drags.
    const outside = (event: PointerEvent) => {
      const bounds = dialog.getBoundingClientRect();
      return event.clientX < bounds.left || event.clientX > bounds.right
        || event.clientY < bounds.top || event.clientY > bounds.bottom;
    };
    let startedOutside: number | null = null;
    function start(event: PointerEvent) {
      startedOutside = !busy && event.button === 0 && outside(event) ? event.pointerId : null;
    }
    function finish(event: PointerEvent) {
      if (!busy && startedOutside === event.pointerId && outside(event)) dialog.close();
      startedOutside = null;
    }
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      dialog.addEventListener('pointerdown', start);
      dialog.addEventListener('pointerup', finish);
    }
    return () => {
      element.removeEventListener('close', closed);
      element.removeEventListener('pointerdown', start);
      element.removeEventListener('pointerup', finish);
      if (element.open) element.close();
      // Svelte can detach the dialog before close() restores focus on Cancel.
      if (document.activeElement === document.body && trigger instanceof HTMLElement && trigger.isConnected) {
        trigger.focus({ preventScroll: true });
      }
    };
  });
</script>

<dialog
  bind:this={dialog}
  closedby={busy ? 'none' : 'any'}
  class:compact
  aria-labelledby={titleId}
  oncancel={event => { if (busy) event.preventDefault(); }}
>
  {@render children()}
</dialog>

<style>
  dialog {
    width: min(35rem, 100% - 1.5rem);
    max-width: none;
    max-height: calc(100vh - 2rem);
    max-height: calc(100dvh - 2rem);
    overflow-y: auto;
    overflow-wrap: anywhere;
    color: var(--foreground);
    background: var(--card);
    border: 2px solid var(--border);
    border-radius: var(--radius-lg);
    margin: auto;
    --modal-padding: clamp(1rem, 4vw, 1.5rem);
    padding: var(--modal-padding);
    box-shadow: 0 6px 0 var(--border), 0 18px 56px rgb(0 0 0 / 18%);
    container-type: inline-size;
  }

  dialog.compact {
    width: min(26rem, 100% - 1.5rem);
  }

  dialog:modal {
    overscroll-behavior: contain;
  }

  dialog::backdrop {
    background: rgb(15 18 28 / 50%);
    overflow: hidden;
    overscroll-behavior: contain;
  }

  dialog :global(:focus-visible) {
    outline: 2px solid var(--foreground);
    outline-offset: 2px;
  }

  dialog :global(button) {
    min-height: 2.75rem;
    white-space: normal;
  }
</style>
