import { describe, expect, test } from 'bun:test';

/**
 * Regression tests for the forward-gate conversation window.
 *
 * Live-bug context (2026-06-04): "hey xena" forwarded (bare-alias match) and
 * got a reply, but the follow-up "how u doing" 10 seconds later was dropped
 * (forward=false reason=channel_post_without_mention). Users expect a natural
 * back-and-forth after engaging the bot. Design: any forwarded exchange or
 * bot reply opens/refreshes a sliding per-channel window; while open, channel
 * posts forward without a mention; a lull closes it; a fresh mention re-arms.
 */

async function makeGatePeer(opts: { windowMs?: number; threadActive?: boolean } = {}) {
  const { DecentHermesPeer } = await import(`../src/peer.js?real=${Date.now()}-${Math.random()}`);
  const peer = Object.create((DecentHermesPeer as any).prototype) as any;
  peer.alias = 'Xena';
  peer.conversationWindowMs = opts.windowMs ?? 10 * 60_000;
  peer.channelConversationUntil = new Map();
  peer.peer = {
    hasMyMessageInChannelThread: () => opts.threadActive ?? false,
  };
  return peer;
}

describe('forward gate conversation window', () => {
  test('baseline: channel post without mention and no window is dropped', async () => {
    const peer = await makeGatePeer();
    const decision = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'how u doing',
      channelId: 'chan-1',
    });
    expect(decision.forward).toBe(false);
  });

  test('mention forwards and opens the conversation window for follow-ups', async () => {
    const peer = await makeGatePeer();

    const first = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'hey xena',
      channelId: 'chan-1',
    });
    expect(first.forward).toBe(true);

    // The follow-up WITHOUT a mention now forwards via the window.
    const followUp = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'how u doing',
      channelId: 'chan-1',
    });
    expect(followUp.forward).toBe(true);
    expect(followUp.reason).toBe('conversation_window');
  });

  test('bot replies refresh the window (touchConversationWindow)', async () => {
    const peer = await makeGatePeer();
    peer.touchConversationWindow('chan-1');

    const decision = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'follow-up without mention',
      channelId: 'chan-1',
    });
    expect(decision.forward).toBe(true);
    expect(decision.reason).toBe('conversation_window');
  });

  test('window is per-channel', async () => {
    const peer = await makeGatePeer();
    peer.touchConversationWindow('chan-1');

    const otherChannel = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'no mention here',
      channelId: 'chan-2',
    });
    expect(otherChannel.forward).toBe(false);
  });

  test('an expired window closes the gate again, and a fresh mention re-arms it', async () => {
    const peer = await makeGatePeer();
    peer.touchConversationWindow('chan-1');
    // Simulate the lull: force the window into the past.
    peer.channelConversationUntil.set('chan-1', Date.now() - 1);

    const lulled = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'anyone here?',
      channelId: 'chan-1',
    });
    expect(lulled.forward).toBe(false);

    const rearm = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: '@Xena you back?',
      channelId: 'chan-1',
    });
    expect(rearm.forward).toBe(true);

    const followUp = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'cool, no mention this time',
      channelId: 'chan-1',
    });
    expect(followUp.forward).toBe(true);
    expect(followUp.reason).toBe('conversation_window');
  });

  test('window-forwarded messages slide the window forward', async () => {
    const peer = await makeGatePeer();
    peer.touchConversationWindow('chan-1');
    const before = peer.channelConversationUntil.get('chan-1');

    // Wait a tick so the slide is observable.
    await new Promise((r) => setTimeout(r, 5));
    const decision = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'still chatting',
      channelId: 'chan-1',
    });
    expect(decision.forward).toBe(true);
    expect(peer.channelConversationUntil.get('chan-1')).toBeGreaterThan(before);
  });

  test('windowMs=0 disables the window entirely (mention-only mode)', async () => {
    const peer = await makeGatePeer({ windowMs: 0 });
    peer.touchConversationWindow('chan-1');

    const decision = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'no mention',
      channelId: 'chan-1',
    });
    expect(decision.forward).toBe(false);
  });

  test('active-thread forwarding still works and does not depend on the window', async () => {
    const peer = await makeGatePeer({ windowMs: 0, threadActive: true });
    const decision = peer.shouldForwardIncomingMessage({
      chatType: 'channel',
      content: 'thread follow-up',
      channelId: 'chan-1',
      threadId: 'thread-1',
    });
    expect(decision.forward).toBe(true);
    expect(decision.reason).toBe('active_thread');
  });

  test('DMs always forward', async () => {
    const peer = await makeGatePeer({ windowMs: 0 });
    const decision = peer.shouldForwardIncomingMessage({
      chatType: 'direct',
      content: 'hi',
    });
    expect(decision.forward).toBe(true);
  });
});
