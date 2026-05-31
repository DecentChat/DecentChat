import { describe, expect, mock, test } from 'bun:test';
import { ChatController } from '../../src/app/ChatController';

function makeControllerWithMessage(message: any): any {
  const ctrl = Object.create(ChatController.prototype) as any;

  ctrl.state = {
    myPeerId: 'me',
    myAlias: 'Me',
    readyPeers: new Set<string>(),
    connectedPeers: new Set<string>(),
    connectingPeers: new Set<string>(),
    activeWorkspaceId: null,
    activeChannelId: 'ch-1',
    activeThreadId: null,
    threadOpen: false,
    sidebarOpen: false,
    activeDirectConversationId: null,
    workspaceAliases: {},
  };

  ctrl.messageStore = { getMessages: mock(() => [message]) };
  ctrl.workspaceManager = { getAllWorkspaces: mock(() => []) };
  ctrl.directConversationStore = { conversations: new Map<string, any>() };
  ctrl.contactStore = { getSync: mock((peerId: string) => ({ displayName: `User ${peerId}` })) };
  ctrl.publicWorkspaceController = { getMemberAlias: mock(() => null) };
  ctrl.custodyStore = { getMessageRecipientDeliveryState: mock(() => []) };

  return ctrl;
}

describe('ChatController delivery summary data', () => {
  test('returns acked/total counts and per-recipient state', () => {
    const message = {
      id: 'm-1',
      channelId: 'ch-1',
      senderId: 'me',
      status: 'sent',
      recipientPeerIds: ['alice', 'bob', 'carol'],
      ackedBy: ['alice', 'bob'],
      ackedAt: { alice: 100, bob: 110 },
      readBy: ['bob'],
      readAt: { bob: 120 },
    };
    const ctrl = makeControllerWithMessage(message);

    const summary = ChatController.prototype.getMessageDeliverySummary.call(ctrl, 'm-1');

    expect(summary).toEqual({
      messageId: 'm-1',
      channelId: 'ch-1',
      status: 'sent',
      acked: 2,
      read: 1,
      total: 3,
      recipients: [
        { peerId: 'alice', name: 'User alice', state: 'acked', ackedAt: 100 },
        { peerId: 'bob', name: 'User bob', state: 'read', ackedAt: 110, readAt: 120 },
        { peerId: 'carol', name: 'User carol', state: 'pending' },
      ],
    });
  });

  test('hydrates delivery counts from custody recipient state query', () => {
    const message = {
      id: 'm-custody',
      channelId: 'ch-1',
      senderId: 'me',
      status: 'sent',
      recipientPeerIds: ['alice', 'bob', 'carol'],
      ackedBy: [],
      ackedAt: {},
      readBy: [],
      readAt: {},
    };
    const ctrl = makeControllerWithMessage(message);
    ctrl.custodyStore = {
      getMessageRecipientDeliveryState: mock(() => ([
        { peerId: 'alice', state: 'acknowledged', at: 210 },
        { peerId: 'bob', state: 'read', at: 220 },
        { peerId: 'carol', state: 'delivered', at: 230 },
      ])),
    };

    const summary = ChatController.prototype.getMessageDeliverySummary.call(ctrl, 'm-custody');

    expect(summary).toEqual({
      messageId: 'm-custody',
      channelId: 'ch-1',
      status: 'sent',
      acked: 2,
      read: 1,
      total: 3,
      recipients: [
        { peerId: 'alice', name: 'User alice', state: 'acked', ackedAt: 210 },
        { peerId: 'bob', name: 'User bob', state: 'read', ackedAt: 220, readAt: 220 },
        { peerId: 'carol', name: 'User carol', state: 'delivered', deliveredAt: 230 },
      ],
    });
  });

  test('getMessageReceiptInfo includes per-recipient status rows for the modal inspector', () => {
    const message = {
      id: 'm-info',
      channelId: 'ch-1',
      senderId: 'me',
      status: 'sent',
      recipientPeerIds: ['alice', 'bob', 'carol'],
      ackedBy: ['alice'],
      ackedAt: { alice: 100 },
      readBy: [],
      readAt: {},
    };
    const ctrl = makeControllerWithMessage(message);
    ctrl.custodyStore = {
      getMessageRecipientDeliveryState: mock(() => ([
        { peerId: 'carol', state: 'delivered', at: 130 },
      ])),
    };

    const info = ChatController.prototype.getMessageReceiptInfo.call(ctrl, 'm-info');

    expect(info).toEqual({
      messageId: 'm-info',
      channelId: 'ch-1',
      recipients: [
        { peerId: 'alice', name: 'User alice' },
        { peerId: 'bob', name: 'User bob' },
        { peerId: 'carol', name: 'User carol' },
      ],
      recipientStates: [
        { peerId: 'alice', name: 'User alice', state: 'acked', at: 100, ackedAt: 100 },
        { peerId: 'bob', name: 'User bob', state: 'pending' },
        { peerId: 'carol', name: 'User carol', state: 'delivered', at: 130, deliveredAt: 130 },
      ],
      delivered: [
        { peerId: 'alice', name: 'User alice', at: 100 },
        { peerId: 'carol', name: 'User carol', at: 130 },
      ],
      read: [],
      pending: [
        { peerId: 'bob', name: 'User bob' },
      ],
    });
  });

  test('returns null when active channel does not contain message', () => {
    const ctrl = makeControllerWithMessage({
      id: 'm-other',
      channelId: 'ch-1',
      senderId: 'me',
      status: 'sent',
      recipientPeerIds: ['alice'],
      ackedBy: [],
      readBy: [],
    });

    const summary = ChatController.prototype.getMessageDeliverySummary.call(ctrl, 'm-missing');
    expect(summary).toBeNull();
  });
});
