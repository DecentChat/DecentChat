import { describe, expect, test } from 'bun:test';

/**
 * Regression tests for the streamed-reply delivery reliability layer.
 *
 * Live-bug context (2026-06-04): every bot reply leaves the bridge as
 * fire-and-forget stream-start/delta/done frames. transport.send() returns
 * `false` on a flapping data channel, every stream sender ignored the boolean,
 * and nothing ever retried — replies persisted locally as status=pending and
 * were never seen by the user ("why u not replying?").
 */

type SentFrame = { peerId: string; payload: any };

function makeDeliveryHarness(opts: {
  connectedPeers?: string[];
  members?: string[];
  sendResult?: (peerId: string, payload: any) => boolean;
} = {}) {
  const sent: SentFrame[] = [];
  const storeData = new Map<string, unknown>();
  const messagesByChannel = new Map<string, any[]>();
  const persistedChannels: string[] = [];

  const connected = opts.connectedPeers ?? ['peer-web'];
  const members = opts.members ?? ['peer-web'];

  return {
    sent,
    storeData,
    messagesByChannel,
    persistedChannels,
    async makePeer() {
      const { DecentChatNodePeer } = await import(`../src/peer/DecentChatNodePeer.js?real=${Date.now()}-${Math.random()}`);
      const peer = Object.create((DecentChatNodePeer as any).prototype) as any;
      peer.myPeerId = 'peer-self';
      peer.startedAt = Date.now();
      peer.streamFrameFailures = new Map();
      peer.pendingStreamDeliveries = new Map();
      peer.store = {
        get: (key: string, def?: unknown) => (storeData.has(key) ? storeData.get(key) : def),
        set: (key: string, value: unknown) => { storeData.set(key, value); },
      };
      peer.transport = {
        getConnectedPeers: () => connected,
        send: (peerId: string, payload: any) => {
          const ok = opts.sendResult ? opts.sendResult(peerId, payload) : true;
          if (ok) sent.push({ peerId, payload });
          return ok;
        },
      };
      peer.workspaceManager = {
        getWorkspace: (workspaceId: string) =>
          workspaceId === 'ws-1'
            ? { id: 'ws-1', members: members.map((peerId) => ({ peerId })), channels: [{ id: 'chan-1', name: 'general' }] }
            : null,
      };
      peer.messageStore = {
        createMessage: async (channelId: string, senderId: string, content: string, type: string, threadId?: string) => ({
          id: 'generated-id',
          channelId,
          senderId,
          content,
          type,
          threadId,
          timestamp: Date.now(),
          prevHash: 'x',
          status: 'pending',
        }),
        addMessage: async (msg: any) => {
          const msgs = messagesByChannel.get(msg.channelId) ?? [];
          msgs.push(msg);
          messagesByChannel.set(msg.channelId, msgs);
          return { success: true };
        },
        getMessages: (channelId: string) => messagesByChannel.get(channelId) ?? [],
      };
      peer.persistMessagesForChannel = (channelId: string) => { persistedChannels.push(channelId); };
      peer.removePendingAck = async () => {};
      peer.custodyStore = { applyReceipt: async () => {} };
      peer.offlineQueue = { applyReceipt: async () => {} };
      peer.recordManifestDomain = () => {};
      peer.findWorkspaceIdForChannel = (channelId: string) => (channelId === 'chan-1' ? 'ws-1' : undefined);
      peer.opts = { account: { alias: 'Xena' }, log: { info: () => {}, warn: () => {}, error: () => {} } };
      return peer;
    },
  };
}

describe('stream delivery reliability', () => {
  test('failed stream frame schedules redelivery; explicit redelivery re-streams the full message', async () => {
    let failSends = true;
    const harness = makeDeliveryHarness({
      sendResult: () => !failSends,
    });
    const peer = await harness.makePeer();

    // Initial stream: every frame send fails (flapping data channel).
    await peer.startStream({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-1' });
    await peer.sendStreamDelta({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-1', content: 'hello there' });
    await peer.sendStreamDone({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-1' });

    await peer.persistMessageLocally('chan-1', 'ws-1', 'hello there', undefined, undefined, 'msg-1');

    const entry = peer.pendingStreamDeliveries.get('msg-1');
    expect(entry).toBeDefined();
    expect(entry.recipients['peer-web']).toBeDefined();
    // Frames failed → no successful attempt recorded yet.
    expect(entry.recipients['peer-web'].attempts).toBe(0);

    // Channel recovers.
    failSends = false;
    await peer.redeliverPendingStreamsToPeer('peer-web');

    const types = harness.sent.map((f) => f.payload.type);
    expect(types).toEqual(['stream-start', 'stream-delta', 'stream-done']);
    expect(harness.sent.every((f) => f.payload.messageId === 'msg-1' || f.payload.type !== 'stream-start')).toBe(true);
    expect(harness.sent[1].payload.content).toBe('hello there');
    expect(peer.pendingStreamDeliveries.get('msg-1').recipients['peer-web'].attempts).toBe(1);
  });

  test('successful initial stream still tracks delivery until acked', async () => {
    const harness = makeDeliveryHarness();
    const peer = await harness.makePeer();

    await peer.startStream({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-2' });
    await peer.sendStreamDelta({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-2', content: 'reply' });
    await peer.sendStreamDone({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-2' });
    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-2');

    const entry = peer.pendingStreamDeliveries.get('msg-2');
    expect(entry.recipients['peer-web'].acked).toBe(false);
    expect(entry.recipients['peer-web'].attempts).toBe(1);
  });

  test('inbound ack clears the pending delivery and marks the stored message delivered', async () => {
    const harness = makeDeliveryHarness();
    const peer = await harness.makePeer();

    await peer.sendStreamDelta({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-3', content: 'reply' });
    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-3');
    expect(peer.pendingStreamDeliveries.has('msg-3')).toBe(true);

    await peer.handleInboundReceipt('peer-web', { messageId: 'msg-3', channelId: 'chan-1' }, 'acknowledged');

    expect(peer.pendingStreamDeliveries.has('msg-3')).toBe(false);
    const stored = harness.messagesByChannel.get('chan-1')!.find((m) => m.id === 'msg-3');
    expect(stored.status).toBe('delivered');
  });

  test('maintenance redelivery respects backoff and the attempt cap', async () => {
    const harness = makeDeliveryHarness();
    const peer = await harness.makePeer();

    await peer.sendStreamDelta({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-4', content: 'reply' });
    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-4');
    harness.sent.length = 0;

    const entry = peer.pendingStreamDeliveries.get('msg-4');

    // Fresh attempt → inside backoff → nothing sent.
    await peer.redeliverPendingStreams();
    expect(harness.sent.length).toBe(0);

    // Force the backoff window to have elapsed.
    entry.recipients['peer-web'].lastAttemptAt = Date.now() - 60 * 60 * 1000;
    await peer.redeliverPendingStreams();
    expect(harness.sent.map((f) => f.payload.type)).toEqual(['stream-start', 'stream-delta', 'stream-done']);

    // Cap reached → no more sends.
    harness.sent.length = 0;
    entry.recipients['peer-web'].attempts = 99;
    entry.recipients['peer-web'].lastAttemptAt = 0;
    await peer.redeliverPendingStreams();
    expect(harness.sent.length).toBe(0);
  });

  test('redelivery skips disconnected peers', async () => {
    const harness = makeDeliveryHarness({ connectedPeers: [] , members: ['peer-web'] });
    const peer = await harness.makePeer();

    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-5');
    harness.sent.length = 0;
    const entry = peer.pendingStreamDeliveries.get('msg-5');
    entry.recipients['peer-web'].lastAttemptAt = 0;

    await peer.redeliverPendingStreams();
    expect(harness.sent.length).toBe(0);
  });

  test('pending deliveries survive a restart via the store', async () => {
    const harness = makeDeliveryHarness();
    const peer = await harness.makePeer();

    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-6');
    expect(harness.storeData.has('pending-stream-deliveries')).toBe(true);

    const reborn = await harness.makePeer();
    reborn.loadPendingStreamDeliveries();
    expect(reborn.pendingStreamDeliveries.has('msg-6')).toBe(true);
    expect(reborn.pendingStreamDeliveries.get('msg-6').recipients['peer-web'].acked).toBe(false);
  });

  test('failed re-streams do not consume the attempt budget (flapping channel)', async () => {
    let failSends = false;
    const harness = makeDeliveryHarness({ sendResult: () => !failSends });
    const peer = await harness.makePeer();

    await peer.sendStreamDelta({ channelId: 'chan-1', workspaceId: 'ws-1', messageId: 'msg-8', content: 'reply' });
    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-8');
    const entry = peer.pendingStreamDeliveries.get('msg-8');
    expect(entry.recipients['peer-web'].attempts).toBe(1);

    // Simulate a reconnect storm with a flapping channel: every re-stream
    // fails. The budget must NOT burn down (the original review finding).
    failSends = true;
    for (let i = 0; i < 10; i += 1) {
      entry.recipients['peer-web'].lastAttemptAt = 0; // bypass debounce per cycle
      await peer.redeliverPendingStreamsToPeer('peer-web');
    }
    expect(entry.recipients['peer-web'].attempts).toBe(1);

    // Channel stabilizes → next redelivery succeeds and counts.
    failSends = false;
    entry.recipients['peer-web'].lastAttemptAt = 0;
    await peer.redeliverPendingStreamsToPeer('peer-web');
    expect(entry.recipients['peer-web'].attempts).toBe(2);
  });

  test('reconnect redelivery is debounced against handshake storms', async () => {
    const harness = makeDeliveryHarness();
    const peer = await harness.makePeer();

    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-9');
    harness.sent.length = 0;

    // Initial stream succeeded moments ago (lastAttemptAt = now) — a burst
    // of reconnects within the debounce window must not re-stream.
    await peer.redeliverPendingStreamsToPeer('peer-web');
    await peer.redeliverPendingStreamsToPeer('peer-web');
    expect(harness.sent.length).toBe(0);
  });

  test('entries are dropped once every recipient is settled (acked or attempt-capped)', async () => {
    const harness = makeDeliveryHarness();
    const peer = await harness.makePeer();

    await peer.persistMessageLocally('chan-1', 'ws-1', 'reply', undefined, undefined, 'msg-10');
    const entry = peer.pendingStreamDeliveries.get('msg-10');

    // Old client that never acks: cap the attempts via redeliveries.
    entry.recipients['peer-web'].attempts = 5;
    entry.recipients['peer-web'].lastAttemptAt = 0;
    await peer.redeliverPendingStreamsToPeer('peer-web');
    // 6th successful attempt → capped → settled → entry pruned, no 24h pinning.
    expect(peer.pendingStreamDeliveries.has('msg-10')).toBe(false);
  });

  test('the pending-deliveries map is hard-capped (oldest evicted)', async () => {
    const harness = makeDeliveryHarness();
    const peer = await harness.makePeer();

    for (let i = 0; i < 205; i += 1) {
      await peer.persistMessageLocally('chan-1', 'ws-1', `reply ${i}`, undefined, undefined, `msg-cap-${i}`);
    }
    expect(peer.pendingStreamDeliveries.size).toBeLessThanOrEqual(200);
    expect(peer.pendingStreamDeliveries.has('msg-cap-0')).toBe(false);   // oldest evicted
    expect(peer.pendingStreamDeliveries.has('msg-cap-204')).toBe(true);  // newest kept
  });

  test('direct-message streams track the DM peer as the only recipient', async () => {
    const harness = makeDeliveryHarness({ connectedPeers: ['peer-dm'], members: [] });
    const peer = await harness.makePeer();

    await peer.persistMessageLocally('peer-dm', 'direct', 'dm reply', undefined, undefined, 'msg-7', undefined, ['peer-dm']);

    const entry = peer.pendingStreamDeliveries.get('msg-7');
    expect(entry).toBeDefined();
    expect(Object.keys(entry.recipients)).toEqual(['peer-dm']);
    expect(entry.isDirect).toBe(true);
  });
});
