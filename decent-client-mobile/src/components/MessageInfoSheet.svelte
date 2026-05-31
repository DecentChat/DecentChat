<svelte:options runes={true} />

<script lang="ts">
  import type { MessageDeliveryReceiptInfo } from 'decent-client-core';

  type Props = {
    open: boolean;
    info: MessageDeliveryReceiptInfo | null;
    onClose?: (() => void) | undefined;
  };

  let { open, info, onClose }: Props = $props();

  type StateKind = 'pending' | 'delivered' | 'acked' | 'read';

  const recipientStates = $derived(info?.recipientStates ?? []);
  const totalCount = $derived(recipientStates.length);
  const readCount = $derived(recipientStates.filter((r) => r.state === 'read').length);
  const deliveredCount = $derived(
    recipientStates.filter((r) => r.state === 'delivered' || r.state === 'acked' || r.state === 'read').length,
  );

  function handleBackdropClick(event: MouseEvent): void {
    if (event.target !== event.currentTarget) return;
    onClose?.();
  }

  function stateBadge(state: StateKind): { label: string; cls: string } {
    if (state === 'read') return { label: 'Read', cls: 'read' };
    if (state === 'acked' || state === 'delivered') return { label: 'Delivered', cls: 'delivered' };
    return { label: 'Pending', cls: 'pending' };
  }

  function stateAt(recipient: { at?: number; readAt?: number; ackedAt?: number; deliveredAt?: number; state: StateKind }): number | undefined {
    if (typeof recipient.at === 'number') return recipient.at;
    if (recipient.state === 'read') return recipient.readAt ?? recipient.ackedAt;
    if (recipient.state === 'acked') return recipient.ackedAt;
    if (recipient.state === 'delivered') return recipient.deliveredAt;
    return undefined;
  }

  function formatAt(ts?: number): string {
    if (typeof ts !== 'number') return '';
    const date = new Date(ts);
    const now = new Date();
    const sameDay = date.toDateString() === now.toDateString();
    return new Intl.DateTimeFormat(undefined, sameDay
      ? { hour: '2-digit', minute: '2-digit' }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
  }
</script>

{#if open && info}
  <div class="sheet-overlay" role="presentation" onclick={handleBackdropClick}>
    <section class="sheet" role="dialog" aria-modal="true" aria-label="Message info">
      <div class="grabber" aria-hidden="true"></div>

      <header class="sheet-header">
        <h2>Message info</h2>
        <button type="button" class="close" aria-label="Close" onclick={() => onClose?.()}>✕</button>
      </header>

      <div class="summary">
        <div class="summary-stat">
          <span class="stat-value">{readCount}</span>
          <span class="stat-label">Read</span>
        </div>
        <div class="summary-stat">
          <span class="stat-value">{deliveredCount}</span>
          <span class="stat-label">Delivered</span>
        </div>
        <div class="summary-stat">
          <span class="stat-value">{totalCount}</span>
          <span class="stat-label">Recipients</span>
        </div>
      </div>

      {#if totalCount === 0}
        <p class="empty">No recipients to report yet.</p>
      {:else}
        <ul class="recipient-list">
          {#each recipientStates as recipient (recipient.peerId)}
            {@const badge = stateBadge(recipient.state)}
            <li>
              <div class="recipient-avatar" aria-hidden="true">
                {(recipient.name || recipient.peerId).slice(0, 1).toUpperCase()}
              </div>
              <div class="recipient-meta">
                <span class="recipient-name">{recipient.name || recipient.peerId.slice(0, 8)}</span>
                <span class="recipient-peer">{recipient.peerId.slice(0, 8)}</span>
              </div>
              <div class="recipient-state">
                <span class="badge {badge.cls}">{badge.label}</span>
                {#if stateAt(recipient)}
                  <time>{formatAt(stateAt(recipient))}</time>
                {/if}
              </div>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
{/if}

<style>
  .sheet-overlay {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: rgba(0, 0, 0, 0.54);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: flex-end;
    justify-content: center;
  }

  .sheet {
    width: min(520px, 100%);
    max-height: 80vh;
    display: flex;
    flex-direction: column;
    background: #17242c;
    border-top-left-radius: var(--radius-lg);
    border-top-right-radius: var(--radius-lg);
    border: 1px solid var(--color-border);
    border-bottom: none;
    box-shadow: 0 -18px 42px rgba(0, 0, 0, 0.45);
    padding: var(--space-2) var(--space-4) calc(var(--space-4) + var(--safe-bottom));
    animation: sheet-rise 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }

  @keyframes sheet-rise {
    from { transform: translateY(18px); opacity: 0.6; }
    to { transform: translateY(0); opacity: 1; }
  }

  .grabber {
    width: 38px;
    height: 4px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.2);
    margin: var(--space-2) auto;
  }

  .sheet-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }

  h2 {
    margin: 0;
    font-size: 18px;
    letter-spacing: -0.02em;
    color: var(--color-text);
  }

  .close {
    width: 34px;
    height: 34px;
    border-radius: 999px;
    border: 1px solid var(--color-border);
    background: var(--color-surface);
    color: var(--color-text-muted);
    flex: 0 0 auto;
    font-size: 15px;
  }

  .summary {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: var(--space-2);
    margin: var(--space-3) 0;
  }

  .summary-stat {
    display: grid;
    gap: 2px;
    place-items: center;
    padding: var(--space-3) var(--space-2);
    border-radius: var(--radius-md);
    background: var(--color-surface);
    border: 1px solid var(--color-border);
  }

  .stat-value {
    font-size: 20px;
    font-weight: 700;
    color: var(--color-text);
  }

  .stat-label {
    font-size: 12px;
    color: var(--color-text-muted);
  }

  .empty {
    margin: var(--space-4) 0;
    text-align: center;
    color: var(--color-text-muted);
    font-size: 14px;
  }

  .recipient-list {
    list-style: none;
    margin: 0;
    padding: 0;
    overflow-y: auto;
    min-height: 0;
  }

  .recipient-list li {
    display: grid;
    grid-template-columns: 40px minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2) 0;
    border-bottom: 1px solid var(--color-divider);
  }

  .recipient-list li:last-child {
    border-bottom: none;
  }

  .recipient-avatar {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    background: linear-gradient(145deg, #2a3d47, #1d2a31);
    color: #d7dce0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 16px;
  }

  .recipient-meta {
    min-width: 0;
    display: grid;
    gap: 1px;
  }

  .recipient-name {
    color: var(--color-text);
    font-size: 15px;
    font-weight: 590;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .recipient-peer {
    color: var(--color-text-muted);
    font-size: 12px;
  }

  .recipient-state {
    display: grid;
    justify-items: end;
    gap: 2px;
  }

  .badge {
    font-size: 12px;
    font-weight: 700;
    padding: 3px 9px;
    border-radius: var(--radius-pill);
  }

  .badge.read {
    color: var(--color-accent);
    background: rgba(108, 92, 231, 0.14);
  }

  .badge.delivered {
    color: var(--color-success);
    background: rgba(46, 204, 113, 0.12);
  }

  .badge.pending {
    color: var(--color-text-muted);
    background: rgba(255, 255, 255, 0.06);
  }

  .recipient-state time {
    font-size: 11px;
    color: var(--color-text-muted);
  }
</style>
