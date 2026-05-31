import { describe, expect, test } from 'bun:test';
import {
  WorkspaceStateSyncDeduper,
  buildWorkspaceStateFingerprint,
  buildWorkspaceStateSnapshotForFingerprint,
} from '../src/workspace/WorkspaceStateSync';

describe('WorkspaceStateSyncDeduper', () => {
  test('suppresses identical workspace-state fingerprints inside cooldown window', () => {
    const deduper = new WorkspaceStateSyncDeduper(5000);
    const fingerprint = buildWorkspaceStateFingerprint('ws-1', {
      name: 'Studio',
      channels: [{ id: 'ch-1', name: 'general', type: 'channel' }],
      members: [{ peerId: 'peer-a', alias: 'Alice', role: 'owner' }],
    });

    expect(deduper.shouldProcess('ws-1', 'peer-a', fingerprint, 1_000)).toBe(true);
    expect(deduper.shouldProcess('ws-1', 'peer-b', fingerprint, 2_000)).toBe(false);
  });

  test('allows identical fingerprints after cooldown', () => {
    const deduper = new WorkspaceStateSyncDeduper(5000);
    const fingerprint = buildWorkspaceStateFingerprint('ws-1', {
      name: 'Studio',
      channels: [{ id: 'ch-1', name: 'general', type: 'channel' }],
      members: [{ peerId: 'peer-a', alias: 'Alice', role: 'owner' }],
    });

    expect(deduper.shouldProcess('ws-1', 'peer-a', fingerprint, 1_000)).toBe(true);
    expect(deduper.shouldProcess('ws-1', 'peer-a', fingerprint, 6_001)).toBe(true);
  });
});

describe('buildWorkspaceStateSnapshotForFingerprint', () => {
  test('normalizes workspace member and ban fields for fingerprinting', () => {
    const snapshot = buildWorkspaceStateSnapshotForFingerprint({
      name: 'Studio',
      description: 'Ops',
      inviteCode: 'INV12345',
      channels: [{ id: 'ch-1', name: 'general', type: 'channel', members: ['peer-b', 'peer-a'] }],
      members: [{ peerId: 'peer-a', alias: 'Alice', role: 'owner', allowWorkspaceDMs: false }],
      bans: [{ peerId: 'peer-z', bannedAt: 123 }],
    });

    expect(snapshot).toEqual({
      name: 'Studio',
      description: 'Ops',
      inviteCode: 'INV12345',
      channels: [
        {
          id: 'ch-1',
          name: 'general',
          type: 'channel',
          deliveryContract: 'direct-members-v1',
          members: ['peer-b', 'peer-a'],
        },
      ],
      members: [
        {
          peerId: 'peer-a',
          alias: 'Alice',
          role: 'owner',
          isBot: false,
          allowWorkspaceDMs: false,
        },
      ],
      bans: [
        {
          peerId: 'peer-z',
          bannedAt: 123,
        },
      ],
    });
  });

  test('accepts caller-provided delivery contract resolver', () => {
    const snapshot = buildWorkspaceStateSnapshotForFingerprint(
      {
        channels: [{ id: 'ch-2', name: 'announcements', type: 'channel', accessPolicy: { mode: 'public-workspace' } }],
      },
      {
        resolveDeliveryContract: (channel) => (
          (channel as { accessPolicy?: { mode?: string } }).accessPolicy?.mode === 'public-workspace'
            ? 'bounded-gossip-v1'
            : 'direct-members-v1'
        ),
      },
    );

    expect((snapshot.channels as Array<{ deliveryContract: string }>)[0]?.deliveryContract).toBe('bounded-gossip-v1');
  });
});
