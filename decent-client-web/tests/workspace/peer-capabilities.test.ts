import { describe, expect, mock, test } from 'bun:test';
import type { PeerCapabilitySet } from '@decentchat/protocol';
import { WorkspaceManager } from '@decentchat/protocol';
import { ChatController } from '../../src/app/ChatController';

function createWorkspaceManager(): WorkspaceManager {
  const workspaceManager = new WorkspaceManager();
  const workspace = workspaceManager.createWorkspace('Workspace', 'me-peer', 'Me', 'pub-me', {
    workspaceId: 'ws-1',
    inviteCode: 'ABCDEFGH',
  });

  workspaceManager.addMember(workspace.id, {
    peerId: 'peer-1',
    alias: 'Peer One',
    publicKey: '',
    joinedAt: Date.now(),
    role: 'member',
  });

  workspace.peerCapabilities = {
    'me-peer': {
      directory: { shardPrefixes: ['aa', 'bb'] },
      relay: { channels: ['general'] },
      archive: { retentionDays: 30 },
      presenceAggregator: true,
    },
  };

  return workspaceManager;
}

function createController(overrides: Record<string, unknown> = {}): any {
  const ctrl = Object.create(ChatController.prototype) as any;
  const workspaceManager = createWorkspaceManager();

  ctrl.state = {
    myPeerId: 'me-peer',
    myAlias: 'Me',
    workspaceAliases: {},
    activeWorkspaceId: 'ws-1',
    connectingPeers: new Set<string>(),
    connectedPeers: new Set<string>(),
    readyPeers: new Set<string>(),
  };

  ctrl.workspaceManager = workspaceManager;
  ctrl.transport = {
    getConnectedPeers: () => [],
    getSignalingStatus: () => [{ connected: true }],
    isConnectingToPeer: () => false,
    connect: mock(async () => {}),
    disconnect: mock(() => {}),
    send: mock(() => true),
    destroy: mock(() => {}),
  };
  ctrl.messageProtocol = {
    createHandshake: mock(async () => ({ publicKey: '', peerId: 'me-peer', protocolVersion: 2 })),
    clearSharedSecret: mock(() => {}),
    clearRatchetState: mock(async () => {}),
    processHandshake: mock(async () => {}),
    hasRatchetState: mock(() => false),
  };

  ctrl.sendControlWithRetry = mock(() => true);
  ctrl.ui = {
    updateSidebar: mock(() => {}),
    showToast: mock(() => {}),
  };

  ctrl.keyStore = { storePeerPublicKey: mock(async () => {}) };
  ctrl.persistentStore = { savePeer: mock(async () => {}) };
  ctrl.clockSync = {
    startSync: mock(() => ({ type: 'time-sync-request' })),
    handleRequest: mock(() => ({ type: 'time-sync-response' })),
    handleResponse: mock(() => {}),
  };

  ctrl.markPeerSeen = mock(() => {});
  ctrl.markPeerConnectSuccess = mock(() => {});
  ctrl.recordTopologyPeerEvent = mock(() => {});
  ctrl.resolveTopologyWorkspaceId = () => 'ws-1';
  ctrl.initiatePeerAuthChallenge = mock(() => {});
  ctrl.ensurePeerInActiveWorkspace = mock(() => {});
  ctrl.sendCurrentPresenceSubscription = mock(() => {});
  ctrl.publishPreKeyBundle = mock(async () => {});

  ctrl.resolveSharedWorkspaceIds = (peerId: string) => (peerId === 'peer-1' ? ['ws-1'] : []);
  ctrl.getTransportConnectedPeerIds = () => [];

  ctrl.peerCapabilities = new Map<string, Set<string>>();
  ctrl.peerConnectedAt = new Map<string, number>();
  ctrl.peerDisconnectCount = new Map<string, number>();
  ctrl.peerLastSeenAt = new Map<string, number>();
  ctrl.peerLastConnectAttemptAt = new Map<string, number>();
  ctrl.peerLastSuccessfulSyncAt = new Map<string, number>();
  ctrl.peerExplorerLastUsedAt = new Map<string, number>();
  ctrl.lastMessageSyncRequestAt = new Map<string, number>();

  ctrl.pendingNegentropyQueries = new Map<string, unknown>();
  ctrl.pendingCompanyTemplateInstallRequests = new Map<string, unknown>();
  ctrl.pendingCompanySimControlRequests = new Map<string, unknown>();
  ctrl.pendingDeliveryWatchTimers = new Map<string, unknown>();
  ctrl.pendingDeliveryRecoveryCooldowns = new Map<string, number>();
  ctrl.lastOfflineQueueFlushAt = new Map<string, number>();
  ctrl.messageSyncInFlight = new Map<string, Promise<void>>();
  ctrl.retryUnackedInFlight = new Map<string, Promise<void>>();
  ctrl.offlineQueueFlushInFlight = new Map<string, Promise<void>>();
  ctrl.scheduledOfflineQueueFlushes = new Map<string, unknown>();
  ctrl.pendingPreKeyBundleFetches = new Map<string, unknown>();
  ctrl.pendingStreams = new Map<string, unknown>();
  ctrl.handshakeInFlight = new Set<string>();
  ctrl.authenticatedPeers = new Set<string>();
  ctrl.pendingAuthChallenges = new Map<string, unknown>();
  ctrl.handshakeReplyAtByPeer = new Map<string, number>();
  ctrl.recentHandshakeTimestamps = [];
  ctrl.lastPostConnectRetryUnackedAt = 0;
  ctrl._restoreComplete = false;
  ctrl._deferredPostConnectPeers = [];
  ctrl.messageGuard = {
    check: mock(() => ({ allowed: true })),
    rateLimiter: { removePeer: mock(() => {}) },
  };

  Object.assign(ctrl, overrides);
  return ctrl;
}

describe('peer capability handshake wiring', () => {
  test('outbound handshake advertises structured peerCapabilities', async () => {
    const ctrl = createController();
    ctrl.setupTransportHandlers();

    await ctrl.transport.onConnect('peer-1');

    const handshakeCall = ctrl.sendControlWithRetry.mock.calls.find((call: any[]) => call[1]?.type === 'handshake');
    expect(handshakeCall).toBeDefined();
    expect(handshakeCall[1]?.peerCapabilities).toEqual<PeerCapabilitySet>({
      directory: { shardPrefixes: ['aa', 'bb'] },
      relay: { channels: ['general'] },
      archive: { retentionDays: 30 },
      presenceAggregator: true,
    });
  });

  test('inbound handshake stores peerCapabilities for the sender peerId', async () => {
    const ctrl = createController();
    ctrl.setupTransportHandlers();

    await ctrl.transport.onMessage('peer-1', {
      type: 'handshake',
      peerId: 'peer-1',
      publicKey: '',
      protocolVersion: 2,
      preKeySupport: false,
      peerCapabilities: {
        directory: { shardPrefixes: ['ff'] },
        relay: { channels: ['alerts'] },
        archive: { retentionDays: 14 },
        presenceAggregator: true,
      },
    });

    const workspace = ctrl.workspaceManager.getWorkspace('ws-1');
    expect(workspace?.peerCapabilities?.['peer-1']).toEqual<PeerCapabilitySet>({
      directory: { shardPrefixes: ['ff'] },
      relay: { channels: ['alerts'] },
      archive: { retentionDays: 14 },
      presenceAggregator: true,
    });
  });
});
