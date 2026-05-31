import { describe, expect, mock, test } from 'bun:test';
import { ChatController } from '../../src/app/ChatController';

describe('bounded relay and fanout selection', () => {
  test('gossip relay uses workspace bounded peers without scanning workspace members', async () => {
    const ctrl = Object.create(ChatController.prototype) as any;

    ctrl.state = {
      myPeerId: 'me-peer',
      activeWorkspaceId: 'ws-1',
      readyPeers: new Set<string>(['relay-target']),
    };

    const workspace = {
      id: 'ws-1',
      get members() {
        throw new Error('workspace.members should not be read directly in bounded gossip relay');
      },
    };

    ctrl.workspaceManager = {
      getWorkspace: mock(() => workspace),
      getBoundedRelayPeers: mock(() => ['relay-target']),
    };
    ctrl.transport = {
      getConnectedPeers: mock(() => ['relay-target']),
      send: mock(() => true),
    };
    ctrl.messageProtocol = {
      hasRatchetState: mock(() => true),
      restoreRatchetState: mock(async () => {}),
    };
    ctrl.encryptMessageWithPreKeyBootstrap = mock(async () => ({ id: 'cipher-1' }));
    ctrl.queueCustodyEnvelope = mock(async () => {});
    ctrl.replicateToCustodians = mock(async () => {});
    ctrl.buildDeferredGossipIntent = mock(() => ({}));
    ctrl.storeDeferredGossipIntent = mock(async () => {});
    ctrl.replicateDeferredGossipIntentToCustodians = mock(async () => {});
    ctrl.recordPendingDelivery = mock(() => {});

    await (ChatController.prototype as any)._gossipRelay.call(
      ctrl,
      'from-peer',
      'msg-1',
      'origin-peer',
      'hello',
      'channel-1',
      { workspaceId: 'ws-1' },
    );

    expect(ctrl.workspaceManager.getBoundedRelayPeers).toHaveBeenCalledWith(
      'ws-1',
      ['me-peer', 'from-peer', 'origin-peer'],
      Number.MAX_SAFE_INTEGER,
    );
    expect(ctrl.transport.send).toHaveBeenCalledWith('relay-target', expect.any(Object));
  });

  test('public-workspace fanout uses bounded connected recipients before full workspace scan', () => {
    const ctrl = Object.create(ChatController.prototype) as any;

    ctrl.state = {
      myPeerId: 'me-peer',
      activeWorkspaceId: 'ws-1',
      activeChannelId: 'ch-1',
      readyPeers: new Set<string>(['peer-b', 'peer-a']),
    };

    const workspace = {
      id: 'ws-1',
      channels: [
        { id: 'ch-1', type: 'channel', accessPolicy: { mode: 'public-workspace' } },
      ],
    };

    ctrl.workspaceManager = {
      getWorkspace: mock(() => workspace),
      isPublicWorkspaceChannel: mock(() => true),
      getBoundedRelayPeers: mock(() => ['peer-a', 'peer-b', 'peer-c']),
    };
    ctrl.transport = {
      getConnectedPeers: mock(() => ['peer-a', 'peer-b', 'peer-c']),
    };
    ctrl.getWorkspaceRecipientPeerIds = mock(() => ['fallback-peer']);
    ctrl.selectDesiredPeers = mock(() => ({ desiredPeerIds: ['peer-b', 'peer-a'], budget: 2 }));
    ctrl.computeHardCap = mock(() => 2);

    const recipients = (ChatController.prototype as any).getChannelDeliveryPeerIds.call(ctrl, 'ch-1', 'ws-1');

    expect(ctrl.workspaceManager.getBoundedRelayPeers).toHaveBeenCalledWith(
      'ws-1',
      ['me-peer'],
      Number.MAX_SAFE_INTEGER,
    );
    expect(ctrl.getWorkspaceRecipientPeerIds).not.toHaveBeenCalled();
    expect(recipients).toEqual(['peer-b', 'peer-a']);
  });

  test('direct-members delivery contract fans out only to explicit members and known devices', () => {
    const ctrl = Object.create(ChatController.prototype) as any;

    ctrl.state = {
      myPeerId: 'me-peer',
      activeWorkspaceId: 'ws-1',
      activeChannelId: 'ch-1',
      readyPeers: new Set<string>(['peer-a']),
    };

    const workspace = {
      id: 'ws-1',
      channels: [
        {
          id: 'ch-1',
          type: 'channel',
          deliveryContract: 'direct-members-v1',
          accessPolicy: { mode: 'public-workspace' },
          members: ['me-peer', 'peer-a'],
        },
      ],
      members: [
        { peerId: 'me-peer', identityId: 'id-me' },
        {
          peerId: 'peer-a',
          identityId: 'id-a',
          devices: [{ peerId: 'peer-a-tablet' }],
        },
        { peerId: 'peer-b', identityId: 'id-b' },
      ],
    };

    ctrl.workspaceManager = {
      getWorkspace: mock(() => workspace),
      isPublicWorkspaceChannel: mock(() => true),
      getBoundedRelayPeers: mock(() => ['peer-a']),
    };
    ctrl.transport = {
      getConnectedPeers: mock(() => ['peer-a']),
    };
    ctrl.deviceRegistry = {
      getAllPeerIds: mock((identityId: string) => (identityId === 'id-a' ? ['peer-a', 'peer-a-phone'] : [])),
    };
    ctrl.getWorkspaceRecipientPeerIds = mock(() => ['peer-fallback']);

    const recipients = (ChatController.prototype as any).getChannelDeliveryPeerIds.call(ctrl, 'ch-1', 'ws-1');

    expect(ctrl.workspaceManager.getBoundedRelayPeers).not.toHaveBeenCalled();
    expect(ctrl.getWorkspaceRecipientPeerIds).not.toHaveBeenCalled();
    expect(recipients).toEqual(['peer-a', 'peer-a-phone', 'peer-a-tablet']);
  });
});
