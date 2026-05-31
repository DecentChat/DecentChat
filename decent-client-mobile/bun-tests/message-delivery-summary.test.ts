import { afterEach, describe, expect, mock, test } from 'bun:test';
import { MobileController } from '../src/app/MobileController';
import * as appState from '../src/stores/appState';

/**
 * Builds a MobileController stub with just enough wiring for the delivery
 * summary methods: a message store, a workspace manager (for channel->workspace
 * resolution + display names), and the real appState.myPeerId store.
 */
function makeController(message: any, opts: { myPeerId?: string } = {}): any {
  const ctrl = Object.create(MobileController.prototype) as any;

  ctrl.messageStore = {
    getMessages: mock((channelId: string) => (message && message.channelId === channelId ? [message] : [])),
  };

  ctrl.workspaceManager = {
    getAllWorkspaces: mock(() => [
      { id: 'ws-1', channels: [{ id: 'ch-1', name: 'general' }] },
    ]),
  };

  ctrl.getPeerDisplayName = mock((peerId: string) => `Name(${peerId})`);

  appState.myPeerId.set(opts.myPeerId ?? 'me');
  return ctrl;
}

afterEach(() => {
  appState.myPeerId.set(null);
});

const ownMessage = (overrides: Record<string, unknown> = {}) => ({
  id: 'm-1',
  channelId: 'ch-1',
  senderId: 'me',
  content: 'hello',
  status: 'sent',
  recipientPeerIds: ['peer-a', 'peer-b', 'peer-c'],
  ackedBy: [],
  readBy: [],
  ...overrides,
});

describe('MobileController.getMessageDeliverySummary', () => {
  test('returns null for an unknown message', () => {
    const ctrl = makeController(null);
    expect(ctrl.getMessageDeliverySummary('ch-1', 'missing')).toBeNull();
  });

  test('returns null for a message I did not send', () => {
    const msg = ownMessage({ senderId: 'peer-a' });
    const ctrl = makeController(msg, { myPeerId: 'me' });
    expect(ctrl.getMessageDeliverySummary('ch-1', 'm-1')).toBeNull();
  });

  test('all recipients pending when no receipts have arrived', () => {
    const ctrl = makeController(ownMessage());
    const summary = ctrl.getMessageDeliverySummary('ch-1', 'm-1');
    expect(summary).not.toBeNull();
    expect(summary.total).toBe(3);
    expect(summary.acked).toBe(0);
    expect(summary.read).toBe(0);
    expect(summary.recipients.every((r: any) => r.state === 'pending')).toBe(true);
  });

  test('reflects acked and read receipts with per-recipient state', () => {
    const msg = ownMessage({
      status: 'delivered',
      ackedBy: ['peer-a', 'peer-b'],
      ackedAt: { 'peer-a': 1000, 'peer-b': 1001 },
      readBy: ['peer-a'],
      readAt: { 'peer-a': 2000 },
    });
    const ctrl = makeController(msg);
    const summary = ctrl.getMessageDeliverySummary('ch-1', 'm-1');

    expect(summary.total).toBe(3);
    expect(summary.acked).toBe(2); // a (read counts as acked) + b
    expect(summary.read).toBe(1); // a

    const byPeer = Object.fromEntries(summary.recipients.map((r: any) => [r.peerId, r]));
    expect(byPeer['peer-a'].state).toBe('read');
    expect(byPeer['peer-a'].readAt).toBe(2000);
    expect(byPeer['peer-b'].state).toBe('acked');
    expect(byPeer['peer-b'].ackedAt).toBe(1001);
    expect(byPeer['peer-c'].state).toBe('pending');
  });

  test('excludes myself from the recipient list', () => {
    const msg = ownMessage({ recipientPeerIds: ['me', 'peer-a'] });
    const ctrl = makeController(msg, { myPeerId: 'me' });
    const summary = ctrl.getMessageDeliverySummary('ch-1', 'm-1');
    expect(summary.total).toBe(1);
    expect(summary.recipients[0].peerId).toBe('peer-a');
  });

  test('resolves recipient display names via the controller', () => {
    const ctrl = makeController(ownMessage({ recipientPeerIds: ['peer-a'] }));
    const summary = ctrl.getMessageDeliverySummary('ch-1', 'm-1');
    expect(summary.recipients[0].name).toBe('Name(peer-a)');
  });
});

describe('MobileController.getMessageReceiptInfo', () => {
  test('returns null when there is no summary', () => {
    const ctrl = makeController(null);
    expect(ctrl.getMessageReceiptInfo('ch-1', 'missing')).toBeNull();
  });

  test('projects the summary into read / delivered / pending buckets', () => {
    const msg = ownMessage({
      ackedBy: ['peer-a', 'peer-b'],
      ackedAt: { 'peer-a': 1000, 'peer-b': 1001 },
      readBy: ['peer-a'],
      readAt: { 'peer-a': 2000 },
    });
    const ctrl = makeController(msg);
    const info = ctrl.getMessageReceiptInfo('ch-1', 'm-1');

    expect(info.read.map((u: any) => u.peerId)).toEqual(['peer-a']);
    // delivered bucket includes delivered + acked + read
    expect(info.delivered.map((u: any) => u.peerId).sort()).toEqual(['peer-a', 'peer-b']);
    expect(info.pending.map((u: any) => u.peerId)).toEqual(['peer-c']);
    expect(info.recipientStates).toHaveLength(3);
  });
});
