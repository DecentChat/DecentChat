import { describe, expect, test } from 'bun:test';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager';

describe('WorkspaceManager.getBoundedRelayPeers', () => {
  test('returns only connected workspace peers with exclusions and cap', () => {
    const wm = new WorkspaceManager();
    const ws = wm.createWorkspace('Workspace', 'me-peer', 'Me', 'pub-me');

    wm.addMember(ws.id, {
      peerId: 'peer-a',
      alias: 'Peer A',
      publicKey: 'pub-a',
      joinedAt: Date.now(),
      role: 'member',
      devices: [
        {
          deviceId: 'peer-a-phone',
          peerId: 'peer-a-device',
          deviceLabel: 'Phone',
          lastSeen: Date.now(),
        },
      ],
    });
    wm.addMember(ws.id, {
      peerId: 'peer-b',
      alias: 'Peer B',
      publicKey: 'pub-b',
      joinedAt: Date.now(),
      role: 'member',
    });

    wm.setConnectedPeerIdsResolver(() => ['peer-x', 'peer-a', 'peer-a-device', 'peer-b', 'peer-a']);

    const selected = wm.getBoundedRelayPeers(ws.id, ['peer-b'], 2);
    expect(selected).toEqual(['peer-a', 'peer-a-device']);
  });

  test('returns empty list when no connected-peer resolver is registered', () => {
    const wm = new WorkspaceManager();
    const ws = wm.createWorkspace('Workspace', 'me-peer', 'Me', 'pub-me');

    wm.addMember(ws.id, {
      peerId: 'peer-a',
      alias: 'Peer A',
      publicKey: 'pub-a',
      joinedAt: Date.now(),
      role: 'member',
    });

    expect(wm.getBoundedRelayPeers(ws.id, [], 5)).toEqual([]);
  });
});
