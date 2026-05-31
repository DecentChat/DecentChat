import { describe, expect, test } from 'bun:test';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager';

const makeMember = (peerId: string, alias: string) => ({
  peerId,
  alias,
  publicKey: `${peerId}-key`,
  joinedAt: Date.now(),
  role: 'member' as const,
});

describe('delivery-contract fanout enforcement', () => {
  test('bounded-gossip-v1 channels use bounded relay peer selection', () => {
    const wm = new WorkspaceManager();
    const ws = wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');
    wm.addMember(ws.id, makeMember('bob', 'Bob'));
    wm.addMember(ws.id, makeMember('carol', 'Carol'));
    wm.addMember(ws.id, makeMember('dave', 'Dave'));

    const general = ws.channels[0];
    expect(general.deliveryContract).toBe('bounded-gossip-v1');

    wm.setConnectedPeerIdsResolver(() => ['alice', 'bob', 'carol', 'dave', 'outsider']);
    const boundedRecipients = wm.getBoundedRelayPeers(ws.id, ['alice'], 2);

    expect(boundedRecipients.length).toBe(2);
    expect(boundedRecipients.every((peerId) => ['bob', 'carol', 'dave'].includes(peerId))).toBe(true);
  });

  test('direct-members-v1 channels limit direct fanout to explicit members only', () => {
    const wm = new WorkspaceManager();
    const ws = wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');
    wm.addMember(ws.id, makeMember('bob', 'Bob'));
    wm.addMember(ws.id, makeMember('carol', 'Carol'));

    const created = wm.createChannel(ws.id, 'private', 'alice', 'channel', ['alice', 'bob']);
    expect(created.success).toBe(true);
    expect(created.channel?.deliveryContract).toBe('direct-members-v1');

    const connectedCandidates = ['bob', 'carol'];
    const directRecipients = connectedCandidates.filter((peerId) =>
      wm.isMemberAllowedInChannel(ws.id, created.channel!.id, peerId),
    );

    expect(directRecipients).toEqual(['bob']);
  });
});
