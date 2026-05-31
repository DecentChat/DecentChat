<svelte:options runes={true} />

<script lang="ts">
  type Props = {
    open: boolean;
    src: string | null;
    alt?: string;
    caption?: string | undefined;
    onClose?: (() => void) | undefined;
  };

  let { open, src, alt = 'Image attachment', caption, onClose }: Props = $props();

  function handleBackdropClick(event: MouseEvent): void {
    // Any click that isn't on a control closes the viewer.
    if ((event.target as HTMLElement)?.dataset?.role === 'control') return;
    onClose?.();
  }

  $effect(() => {
    if (!open) return;
    const handler = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose?.();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  });
</script>

{#if open && src}
  <div class="lightbox-overlay" role="dialog" aria-modal="true" aria-label={alt} onclick={handleBackdropClick}>
    <button type="button" class="close" aria-label="Close image" data-role="control" onclick={() => onClose?.()}>✕</button>

    <img class="lightbox-image" {src} {alt} />

    {#if caption}
      <p class="caption" data-role="control">{caption}</p>
    {/if}
  </div>
{/if}

<style>
  .lightbox-overlay {
    position: fixed;
    inset: 0;
    z-index: 140;
    background: rgba(0, 0, 0, 0.92);
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: calc(var(--safe-top) + var(--space-4)) var(--space-3) calc(var(--safe-bottom) + var(--space-4));
    animation: lightbox-fade 0.18s ease;
  }

  @keyframes lightbox-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }

  .lightbox-image {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
    border-radius: var(--radius-sm);
  }

  .close {
    position: absolute;
    top: calc(var(--safe-top) + var(--space-3));
    right: var(--space-3);
    width: 40px;
    height: 40px;
    border-radius: 999px;
    border: none;
    background: rgba(255, 255, 255, 0.14);
    color: #fff;
    font-size: 18px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }

  .caption {
    margin: var(--space-3) 0 0;
    color: rgba(255, 255, 255, 0.85);
    font-size: 13px;
    text-align: center;
    max-width: 90%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
