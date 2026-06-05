import { describe, expect, mock, test } from 'bun:test';
import { ChatController } from '../../src/app/ChatController';

// Minimal stub that exercises the real ChatController.setupTransportHandlers
// onMessage handler, focused on the stream-done -> delivery ack behaviour.
function createControllerStub(): any {
  const ctrl = Object.create(ChatController.prototype) as any;
  ctrl.state = {
    myPeerId: 'me',
    myAlias: 'me',
    workspaceAliases: {},
    connectedPeers: new Set<string>(),
    connectingPeers: new Set<string>(),
    readyPeers: new Set<string>(),
    activeWorkspaceId: 'ws-1',
    activeChannelId: 'ch-1',
    activeThreadId: null,
    threadOpen: false,
    sidebarOpen: false,
    activeDirectConversationId: null,
  };

  ctrl.pendingStreams = new Map();
  ctrl._gossipSeen = new Map();
  ctrl.activityItems = [];
  ctrl.messageGuard = { check: () => ({ allowed: true }) };
  ctrl.findMessageById = () => undefined;
  ctrl.getActivityUnreadCount = () => 0;
  ctrl.resolveWorkspaceIdByChannelId = () => 'ws-1';
  ctrl.maybeRecordMentionActivity = mock(() => {});
  ctrl.maybeRecordThreadActivity = mock(() => {});
  ctrl.markPeerSeen = mock(() => {});
  ctrl.isTrustedSyncControlMessage = () => false;
  ctrl.isTrustedOfflineReplayMessage = () => false;
  ctrl.persistMessage = mock(async () => {});

  ctrl.workspaceManager = {
    getAllWorkspaces: () => [],
    getWorkspace: () => null,
    getChannel: () => null,
  };

  ctrl.transport = {
    send: mock(() => {}),
    onMessage: undefined,
    onDataConnectionOpen: undefined,
    onConnect: undefined,
    onDisconnect: undefined,
  };

  ctrl.ui = {
    updateChannelHeader: mock(() => {}),
    updateWorkspaceRail: mock(() => {}),
    updateThreadIndicator: mock(() => {}),
    finalizeStreamingMessage: mock(() => {}),
  };

  ctrl.setupTransportHandlers = ChatController.prototype.setupTransportHandlers;
  ctrl.setupTransportHandlers();
  return ctrl;
}

function ackCalls(ctrl: any) {
  return ctrl.transport.send.mock.calls.filter((c: any[]) => c[1]?.type === 'ack');
}

describe('stream-done delivery ack', () => {
  test('acks the sending peer when the streamed message exists locally', async () => {
    const ctrl = createControllerStub();
    ctrl.findMessageById = () => ({ id: 'stream-1', channelId: 'ch-1', content: 'final', senderId: 'bot' });

    await ctrl.transport.onMessage('bot-peer', { type: 'stream-done', messageId: 'stream-1' });

    const acks = ackCalls(ctrl);
    expect(acks).toHaveLength(1);
    expect(acks[0][0]).toBe('bot-peer');
    expect(acks[0][1]).toEqual({ type: 'ack', messageId: 'stream-1', channelId: 'ch-1' });
  });

  test('does NOT ack when stream-done finds no local message (frames lost)', async () => {
    const ctrl = createControllerStub();
    ctrl.findMessageById = () => undefined;

    await ctrl.transport.onMessage('bot-peer', { type: 'stream-done', messageId: 'missing-1' });

    // No ack means the bridge will re-stream rather than mark delivered.
    expect(ackCalls(ctrl)).toHaveLength(0);
  });

  test('re-acks a re-streamed duplicate so the bridge can clear pending state', async () => {
    const ctrl = createControllerStub();
    // Message already finalized locally from a prior stream; bridge re-streamed it.
    ctrl.findMessageById = () => ({ id: 'stream-1', channelId: 'ch-1', content: 'final', senderId: 'bot', streaming: false });

    await ctrl.transport.onMessage('bot-peer', { type: 'stream-done', messageId: 'stream-1' });
    await ctrl.transport.onMessage('bot-peer', { type: 'stream-done', messageId: 'stream-1' });

    const acks = ackCalls(ctrl);
    expect(acks).toHaveLength(2);
    expect(acks[1][1]).toEqual({ type: 'ack', messageId: 'stream-1', channelId: 'ch-1' });
  });

  test('acks against the message channelId, not the active channel', async () => {
    const ctrl = createControllerStub();
    ctrl.findMessageById = () => ({ id: 'stream-9', channelId: 'ch-other', content: 'x', senderId: 'bot' });

    await ctrl.transport.onMessage('bot-peer', { type: 'stream-done', messageId: 'stream-9' });

    const acks = ackCalls(ctrl);
    expect(acks).toHaveLength(1);
    expect(acks[0][1].channelId).toBe('ch-other');
  });
});
