import { describe, expect, test } from 'bun:test';

/**
 * Regression tests for sync-import persistence.
 *
 * Live-bug context (2026-06-04): the bridge rebuilt synced messages WITHOUT
 * their prevHash field and then ran cross-store hash-chain verification on
 * them (importMessages), rejecting 33/47 of the web client's messages as
 * "Tampered message history detected: ... got undefined". Cross-store chain
 * verification can never succeed between peers that received messages in
 * different orders — the web client gave up on it long ago (it uses bulkAdd).
 * The bridge must do the same: dedupe by id, keep original timestamps, persist.
 */

function makeSyncHarness() {
  const sentPayloads: any[] = [];
  const surfacedMessages: any[] = [];
  const persistedChannels: string[] = [];
  const messagesByChannel = new Map<string, any[]>();

  return {
    sentPayloads,
    surfacedMessages,
    persistedChannels,
    messagesByChannel,
    async makePeer() {
      const { DecentChatNodePeer } = await import(`../src/peer/DecentChatNodePeer.js?real=${Date.now()}-${Math.random()}`);
      const peer = Object.create((DecentChatNodePeer as any).prototype) as any;
      peer.startedAt = Date.now();
      peer.myPeerId = 'peer-self';
      peer.store = { get: () => undefined, set: () => {} };
      peer.transport = {
        getConnectedPeers: () => ['peer-remote'],
        send: (_peerId: string, payload: any) => {
          sentPayloads.push(payload);
          return true;
        },
      };
      peer.workspaceManager = {
        getWorkspace: (workspaceId: string) =>
          workspaceId === 'ws-1' ? { id: 'ws-1', members: [{ peerId: 'peer-remote' }] } : null,
      };
      peer.messageStore = {
        getMessages: (channelId: string) => messagesByChannel.get(channelId) ?? [],
        bulkAdd: (messages: any[]) => {
          let added = 0;
          for (const msg of messages) {
            const msgs = messagesByChannel.get(msg.channelId) ?? [];
            if (msgs.some((m) => m.id === msg.id)) continue;
            msgs.push(msg);
            msgs.sort((a, b) => a.timestamp - b.timestamp);
            messagesByChannel.set(msg.channelId, msgs);
            added += 1;
          }
          return added;
        },
      };
      peer.findWorkspaceIdForChannel = (channelId: string) => (channelId === 'chan-1' ? 'ws-1' : undefined);
      peer.persistMessagesForChannel = (channelId: string) => { persistedChannels.push(channelId); };
      peer.enqueueOffline = async () => {};
      peer.opts = {
        log: { info: () => {}, warn: () => {} },
        onIncomingMessage: async (message: any) => { surfacedMessages.push(message); },
      };
      return peer;
    },
  };
}

describe('sync import re-derivation (no cross-store chain rejection)', () => {
  test('persists synced messages that arrive without prevHash, ACKs them, surfaces recent ones', async () => {
    const harness = makeSyncHarness();
    const peer = await harness.makePeer();

    const now = Date.now();
    await peer.handleMessageSyncResponse('peer-remote', {
      type: 'message-sync-response',
      workspaceId: 'ws-1',
      messages: [
        {
          id: 'msg-user-1',
          channelId: 'chan-1',
          senderId: 'peer-remote',
          senderName: 'Alino',
          content: 'hey xena',
          timestamp: now,
          threadId: 'thread-9',
          // NOTE: no prevHash at all — exactly what the live log showed.
        },
      ],
    });

    const stored = harness.messagesByChannel.get('chan-1') ?? [];
    expect(stored.length).toBe(1);
    expect(stored[0].id).toBe('msg-user-1');
    expect(stored[0].timestamp).toBe(now);          // original timestamp preserved
    expect(stored[0].threadId).toBe('thread-9');    // thread metadata preserved
    expect(harness.persistedChannels).toContain('chan-1');

    const acks = harness.sentPayloads.filter((p) => p.type === 'ack');
    expect(acks.length).toBe(1);
    expect(acks[0].messageId).toBe('msg-user-1');

    expect(harness.surfacedMessages.length).toBe(1);
    expect(harness.surfacedMessages[0].messageId).toBe('msg-user-1');
  });

  test('persists out-of-order backfill without rejection and keeps timestamp order', async () => {
    const harness = makeSyncHarness();
    const peer = await harness.makePeer();

    const base = Date.now();
    await peer.handleMessageSyncResponse('peer-remote', {
      type: 'message-sync-response',
      workspaceId: 'ws-1',
      messages: [
        { id: 'msg-new', channelId: 'chan-1', senderId: 'peer-remote', content: 'newer', timestamp: base },
        { id: 'msg-old', channelId: 'chan-1', senderId: 'peer-remote', content: 'older', timestamp: base - 10_000 },
      ],
    });

    const stored = harness.messagesByChannel.get('chan-1') ?? [];
    expect(stored.map((m: any) => m.id)).toEqual(['msg-old', 'msg-new']);
  });

  test('does not re-ACK or re-surface already-stored messages', async () => {
    const harness = makeSyncHarness();
    const peer = await harness.makePeer();
    harness.messagesByChannel.set('chan-1', [
      { id: 'msg-dup', channelId: 'chan-1', senderId: 'peer-remote', content: 'hi', timestamp: Date.now() },
    ]);

    await peer.handleMessageSyncResponse('peer-remote', {
      type: 'message-sync-response',
      workspaceId: 'ws-1',
      messages: [
        { id: 'msg-dup', channelId: 'chan-1', senderId: 'peer-remote', content: 'hi', timestamp: Date.now() },
      ],
    });

    expect(harness.sentPayloads.filter((p) => p.type === 'ack').length).toBe(0);
    expect(harness.surfacedMessages.length).toBe(0);
  });

  test('persists but does not surface messages older than the bridge start', async () => {
    const harness = makeSyncHarness();
    const peer = await harness.makePeer();

    const old = Date.now() - 10 * 60_000;
    peer.startedAt = Date.now(); // bridge started just now; message is 10 min old

    await peer.handleMessageSyncResponse('peer-remote', {
      type: 'message-sync-response',
      workspaceId: 'ws-1',
      messages: [
        { id: 'msg-historic', channelId: 'chan-1', senderId: 'peer-remote', content: 'old news', timestamp: old },
      ],
    });

    const stored = harness.messagesByChannel.get('chan-1') ?? [];
    expect(stored.length).toBe(1); // stored as context
    expect(harness.surfacedMessages.length).toBe(0); // not surfaced to the agent
  });

  test('skips own messages echoed back via sync', async () => {
    const harness = makeSyncHarness();
    const peer = await harness.makePeer();

    await peer.handleMessageSyncResponse('peer-remote', {
      type: 'message-sync-response',
      workspaceId: 'ws-1',
      messages: [
        { id: 'msg-own', channelId: 'chan-1', senderId: 'peer-self', content: 'my own reply', timestamp: Date.now() },
      ],
    });

    expect(harness.messagesByChannel.get('chan-1') ?? []).toHaveLength(0);
    expect(harness.sentPayloads.filter((p) => p.type === 'ack').length).toBe(0);
  });
});
