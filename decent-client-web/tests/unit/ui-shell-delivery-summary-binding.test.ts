import { beforeEach, describe, expect, mock, test } from 'bun:test';

(globalThis as any).$state = <T>(value: T): T => value;

function makeBaseContext(overrides: Partial<any> = {}): any {
  const state = {
    activeWorkspaceId: 'ws-1',
    activeChannelId: 'ch-1',
    activeDirectConversationId: null,
    activeThreadId: null,
    threadOpen: false,
    myPeerId: 'me',
  };

  const callbacks = {
    getAllWorkspaces: mock(() => [{ id: 'ws-1', name: 'Workspace' }]),
    getActivityUnreadCount: mock(() => 0),
    getUnreadCount: mock(() => 0),
    getMessageDeliverySummary: mock(() => null),
  };

  const messageStore = {
    getMessages: mock(() => []),
    getThread: mock(() => []),
    getThreadRoot: mock(() => null),
  };

  const workspaceManager = {
    getWorkspace: mock(() => null),
    getChannels: mock(() => []),
    getChannel: mock(() => null),
  } as any;

  return {
    state,
    workspaceManager,
    messageStore,
    callbacks,
    getPeerAlias: mock((peerId: string) => peerId),
    getMyDisplayName: mock(() => 'Me'),
    getComposePlaceholder: mock(() => 'Message...'),
    getFrequentReactions: mock(() => []),
    peerStatusClass: mock(() => 'offline'),
    peerStatusTitle: mock(() => 'Offline'),
    ...overrides,
  };
}

describe('uiShellSync delivery summary binding', () => {
  beforeEach(async () => {
    const { shellData } = await import('../../src/lib/stores/shell.svelte');
    shellData.messages.messages = [];
    shellData.messages.activeChannelId = null;
    shellData.thread.open = false;
    shellData.thread.parentMessage = null;
    shellData.thread.replies = [];
  });

  test('syncShellMessages binds tooltip delivery data from getMessageDeliverySummary', async () => {
    const { createShellSyncHelpers } = await import('../../src/ui/uiShellSync');
    const { shellData } = await import('../../src/lib/stores/shell.svelte');

    const outgoing = {
      id: 'm-1',
      channelId: 'ch-1',
      senderId: 'me',
      status: 'pending',
      content: 'hello',
      timestamp: Date.now(),
      recipientPeerIds: [],
      ackedBy: [],
      readBy: [],
    } as any;

    const incoming = {
      id: 'm-2',
      channelId: 'ch-1',
      senderId: 'alice',
      status: 'sent',
      content: 'hey',
      timestamp: Date.now(),
      recipientPeerIds: ['me'],
      ackedBy: ['me'],
      readBy: [],
    } as any;

    const ctx = makeBaseContext({
      messageStore: {
        getMessages: mock(() => [outgoing, incoming]),
        getThread: mock(() => []),
        getThreadRoot: mock(() => null),
      },
    });

    ctx.callbacks.getMessageDeliverySummary = mock((messageId: string) => {
      if (messageId !== 'm-1') return null;
      return {
        messageId: 'm-1',
        channelId: 'ch-1',
        status: 'sent',
        acked: 1,
        read: 0,
        total: 2,
        recipients: [
          { peerId: 'alice', name: 'Alice', state: 'acked' },
          { peerId: 'bob', name: 'Bob', state: 'pending' },
        ],
      };
    });

    const helpers = createShellSyncHelpers(ctx);
    helpers.syncShellMessages();

    const [boundOutgoing, untouchedIncoming] = shellData.messages.messages as any[];
    expect(boundOutgoing.id).toBe('m-1');
    expect(boundOutgoing.status).toBe('sent');
    expect(boundOutgoing.recipientPeerIds).toEqual(['alice', 'bob']);
    expect(boundOutgoing.ackedBy).toEqual(['alice']);
    expect(boundOutgoing.readBy).toEqual([]);

    expect(untouchedIncoming.id).toBe('m-2');
    expect(untouchedIncoming.recipientPeerIds).toEqual(['me']);
    expect(untouchedIncoming.ackedBy).toEqual(['me']);
  });

  test('syncShellThread applies delivery-summary binding to parent and replies', async () => {
    const { createShellSyncHelpers } = await import('../../src/ui/uiShellSync');
    const { shellData } = await import('../../src/lib/stores/shell.svelte');

    const parent = {
      id: 'thread-root',
      channelId: 'ch-1',
      senderId: 'me',
      status: 'pending',
      content: 'root',
      timestamp: Date.now(),
      recipientPeerIds: [],
      ackedBy: [],
      readBy: [],
    } as any;

    const reply = {
      id: 'thread-reply',
      channelId: 'ch-1',
      senderId: 'me',
      status: 'pending',
      content: 'reply',
      timestamp: Date.now(),
      recipientPeerIds: [],
      ackedBy: [],
      readBy: [],
      threadId: 'thread-root',
    } as any;

    const ctx = makeBaseContext({
      state: {
        activeWorkspaceId: 'ws-1',
        activeChannelId: 'ch-1',
        activeDirectConversationId: null,
        activeThreadId: 'thread-root',
        threadOpen: true,
        myPeerId: 'me',
      },
      messageStore: {
        getMessages: mock(() => [parent, reply]),
        getThread: mock(() => [reply]),
        getThreadRoot: mock(() => parent),
      },
    });

    ctx.callbacks.getMessageDeliverySummary = mock((messageId: string) => {
      if (messageId === 'thread-root') {
        return {
          messageId,
          channelId: 'ch-1',
          status: 'delivered',
          acked: 1,
          read: 0,
          total: 1,
          recipients: [{ peerId: 'alice', name: 'Alice', state: 'acked' }],
        };
      }
      if (messageId === 'thread-reply') {
        return {
          messageId,
          channelId: 'ch-1',
          status: 'read',
          acked: 1,
          read: 1,
          total: 1,
          recipients: [{ peerId: 'alice', name: 'Alice', state: 'read' }],
        };
      }
      return null;
    });

    const helpers = createShellSyncHelpers(ctx);
    helpers.syncShellThread();

    expect((shellData.thread.parentMessage as any).status).toBe('delivered');
    expect((shellData.thread.parentMessage as any).ackedBy).toEqual(['alice']);
    expect((shellData.thread.parentMessage as any).readBy).toEqual([]);

    expect((shellData.thread.replies[0] as any).status).toBe('read');
    expect((shellData.thread.replies[0] as any).ackedBy).toEqual(['alice']);
    expect((shellData.thread.replies[0] as any).readBy).toEqual(['alice']);
  });
});
