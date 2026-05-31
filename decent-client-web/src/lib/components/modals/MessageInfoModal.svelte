<!--
  MessageInfoModal.svelte — Shows read/delivery receipt details for a message.
  Replaces UIRenderer.showMessageInfo().
-->
<script lang="ts" module>
  import { mount, unmount } from 'svelte';

  interface RecipientStateInfo {
    peerId: string;
    name: string;
    state: 'pending' | 'delivered' | 'acked' | 'read';
    at?: number;
    deliveredAt?: number;
    ackedAt?: number;
    readAt?: number;
  }

  interface ReceiptInfo {
    messageId: string;
    channelId: string;
    recipients: Array<{ peerId: string; name: string; at?: number }>;
    recipientStates?: RecipientStateInfo[];
    delivered: Array<{ peerId: string; name: string; at?: number }>;
    read: Array<{ peerId: string; name: string; at?: number }>;
    pending: Array<{ peerId: string; name: string; at?: number }>;
  }

  export function showMessageInfoModal(info: ReceiptInfo): void {
    const target = document.createElement('div');
    document.body.appendChild(target);

    let instance: Record<string, any> | null = null;
    const cleanup = () => {
      if (instance) { unmount(instance); instance = null; }
      target.remove();
    };

    instance = mount(MessageInfoModal, {
      target,
      props: { info, onClose: cleanup },
    });
  }

  // Self-referencing default export for mount
  import MessageInfoModal from './MessageInfoModal.svelte';
</script>

<script lang="ts">
  interface Props {
    info: ReceiptInfo;
    onClose: () => void;
  }

  let { info, onClose }: Props = $props();

  function fmt(ts?: number): string {
    return ts ? new Date(ts).toLocaleString([], { hour12: false }) : '—';
  }

  function handleOverlayClick(e: MouseEvent) {
    if (e.target === e.currentTarget) onClose();
  }

  function toLegacyRecipientStates(info: ReceiptInfo): RecipientStateInfo[] {
    const states = new Map<string, RecipientStateInfo>();

    for (const recipient of info.recipients) {
      states.set(recipient.peerId, {
        peerId: recipient.peerId,
        name: recipient.name,
        state: 'pending',
      });
    }
    for (const recipient of info.delivered) {
      states.set(recipient.peerId, {
        peerId: recipient.peerId,
        name: recipient.name,
        state: 'delivered',
        ...(typeof recipient.at === 'number' ? { deliveredAt: recipient.at, at: recipient.at } : {}),
      });
    }
    for (const recipient of info.read) {
      states.set(recipient.peerId, {
        peerId: recipient.peerId,
        name: recipient.name,
        state: 'read',
        ...(typeof recipient.at === 'number' ? { readAt: recipient.at, at: recipient.at } : {}),
      });
    }
    for (const recipient of info.pending) {
      states.set(recipient.peerId, {
        peerId: recipient.peerId,
        name: recipient.name,
        state: 'pending',
      });
    }

    return info.recipients
      .map((recipient) => states.get(recipient.peerId))
      .filter((recipient): recipient is RecipientStateInfo => Boolean(recipient));
  }

  const recipientStates = $derived(
    Array.isArray(info.recipientStates) && info.recipientStates.length > 0
      ? info.recipientStates
      : toLegacyRecipientStates(info),
  );

  function stateBadgeClass(state: RecipientStateInfo['state']): 'pending' | 'delivered' | 'acked' {
    if (state === 'read') return 'acked';
    return state;
  }

  function stateLabel(state: RecipientStateInfo['state']): string {
    if (state === 'read') return 'acked';
    return state;
  }

  function stateNote(state: RecipientStateInfo['state']): string {
    return state === 'read' ? 'read' : '';
  }

  function stateAt(recipient: RecipientStateInfo): number | undefined {
    if (typeof recipient.at === 'number') return recipient.at;
    if (recipient.state === 'read') return recipient.readAt ?? recipient.ackedAt;
    if (recipient.state === 'acked') return recipient.ackedAt;
    if (recipient.state === 'delivered') return recipient.deliveredAt;
    return undefined;
  }

  $effect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  });
</script>

<div class="modal-overlay message-info-overlay" onclick={handleOverlayClick} onkeydown={(e) => e.key === 'Escape' && onClose()} role="presentation">
  <div class="modal message-info-modal">
    <h3>Message Info</h3>

    {#snippet recipientSection(title: string, items: Array<{ peerId: string; name: string; at?: number }>)}
      <div class="message-info-section">
        <div class="message-info-title">{title} <span class="message-info-count">({items.length})</span></div>
        {#if items.length > 0}
          <ul class="message-info-list">
            {#each items as user}
              <li>
                <span class="name">{user.name}</span>
                <span class="peer">{user.peerId.slice(0, 8)}</span>
                <span class="at">{fmt(user.at)}</span>
              </li>
            {/each}
          </ul>
        {:else}
          <div class="message-info-empty">—</div>
        {/if}
      </div>
    {/snippet}

    <div class="message-info-section">
      <div class="message-info-title">Per-recipient status <span class="message-info-count">({recipientStates.length})</span></div>
      {#if recipientStates.length > 0}
        <ul class="message-info-list message-info-state-list">
          {#each recipientStates as recipient}
            <li>
              <span class="name">{recipient.name}</span>
              <span class="peer">{recipient.peerId.slice(0, 8)}</span>
              <span class="message-info-state-badge {stateBadgeClass(recipient.state)}">{stateLabel(recipient.state)}</span>
              {#if stateNote(recipient.state)}
                <span class="message-info-state-note">{stateNote(recipient.state)}</span>
              {/if}
              <span class="at">{fmt(stateAt(recipient))}</span>
            </li>
          {/each}
        </ul>
      {:else}
        <div class="message-info-empty">—</div>
      {/if}
    </div>

    {@render recipientSection('Read by', info.read)}
    {@render recipientSection('Delivered to', info.delivered)}
    {@render recipientSection('Pending', info.pending)}

    <div class="message-info-actions">
      <button class="btn-secondary" onclick={onClose}>Close</button>
    </div>
  </div>
</div>
