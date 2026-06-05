import { describe, expect, test } from 'bun:test';

/**
 * Regression test for thread-root resolution on replies.
 *
 * Live-bug context (2026-06-04): a user posts "how are u" INSIDE thread
 * 0aef2a56. Hermes replies to that message (replyTo=<msg id>) without an
 * explicit threadId. The bridge fell back to threadId = replyTo, so the reply
 * was threaded under the user's MESSAGE id — a phantom sub-thread — instead of
 * the thread root. The open thread panel filters on threadId === <root>, so
 * the reply was delivered (status=delivered in the store) yet never visible.
 *
 * Correct behavior: replying to a message that lives in a thread continues
 * THAT thread (root id); replying to a root message threads under it.
 */

describe('DecentChatNodePeer.resolveThreadRootForReply', () => {
  async function makePeer(messagesByChannel: Record<string, any[]>) {
    const { DecentChatNodePeer } = await import(`../src/peer/DecentChatNodePeer.js?real=${Date.now()}-${Math.random()}`);
    const peer = Object.create((DecentChatNodePeer as any).prototype) as any;
    peer.messageStore = {
      getMessages: (channelId: string) => messagesByChannel[channelId] ?? [],
    };
    return peer;
  }

  test('replying to a message inside a thread resolves to the thread root', async () => {
    const peer = await makePeer({
      'chan-1': [
        { id: 'root-1', channelId: 'chan-1', content: 'herE?' },
        { id: 'msg-in-thread', channelId: 'chan-1', threadId: 'root-1', content: 'how are u' },
      ],
    });
    expect(peer.resolveThreadRootForReply('chan-1', 'msg-in-thread')).toBe('root-1');
  });

  test('replying to a root message threads under it', async () => {
    const peer = await makePeer({
      'chan-1': [{ id: 'root-1', channelId: 'chan-1', content: 'herE?' }],
    });
    expect(peer.resolveThreadRootForReply('chan-1', 'root-1')).toBe('root-1');
  });

  test('unknown replied-to message falls back to the replyTo id', async () => {
    const peer = await makePeer({ 'chan-1': [] });
    expect(peer.resolveThreadRootForReply('chan-1', 'ghost-msg')).toBe('ghost-msg');
  });
});

describe('DecentHermesPeer threads replies under the resolved root', () => {
  test('startStream with replyTo to a threaded message persists the reply under the thread root', async () => {
    const { DecentHermesPeer } = await import(`../src/peer.js?real=${Date.now()}-${Math.random()}`);
    const bridge = Object.create((DecentHermesPeer as any).prototype) as any;
    bridge.alias = 'Xena';
    bridge.conversationWindowMs = 0;
    bridge.channelConversationUntil = new Map();
    bridge.activeStreams = new Map();

    const persisted: any[] = [];
    bridge.peer = {
      resolveThreadRootForReply: (_channelId: string, replyToId: string) =>
        replyToId === 'msg-in-thread' ? 'root-1' : replyToId,
      startStream: async () => {},
      sendStreamDelta: async () => {},
      sendStreamDone: async () => {},
      persistMessageLocally: async (
        channelId: string, workspaceId: string, content: string,
        threadId?: string, replyToId?: string, messageId?: string,
      ) => { persisted.push({ channelId, workspaceId, content, threadId, replyToId, messageId }); },
    };
    bridge.waitForRecipientConnectivity = async () => {};
    bridge.resolveWorkspaceForChannel = () => 'ws-1';

    const messageId = await bridge.startStream('ws-1:chan-1', { replyTo: 'msg-in-thread' });
    await bridge.appendStream('ws-1:chan-1', messageId, 'reply text');
    await bridge.finishStream('ws-1:chan-1', messageId);

    expect(persisted).toHaveLength(1);
    expect(persisted[0].threadId).toBe('root-1');     // NOT 'msg-in-thread'
    expect(persisted[0].replyToId).toBe('msg-in-thread');
  });
});
