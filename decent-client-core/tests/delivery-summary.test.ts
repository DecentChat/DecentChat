import { describe, expect, test } from 'bun:test';
import { buildMessageDeliverySummary, buildMessageReceiptInfo } from '../src/delivery/MessageDeliverySummary';

describe('buildMessageDeliverySummary', () => {
  test('hydrates per-recipient status from custody states and computes aggregate counts', () => {
    const summary = buildMessageDeliverySummary({
      messageId: 'm-custody',
      channelId: 'ch-1',
      status: 'sent',
      recipients: ['alice', 'bob', 'carol'],
      ackedBy: [],
      ackedAt: {},
      readBy: [],
      readAt: {},
      custodyRecipientStates: [
        { peerId: 'alice', state: 'acknowledged', at: 210 },
        { peerId: 'bob', state: 'read', at: 220 },
        { peerId: 'carol', state: 'delivered', at: 230 },
      ],
      resolveRecipientName: (peerId) => `User ${peerId}`,
    });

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

  test('normalizes unknown message status to pending', () => {
    const summary = buildMessageDeliverySummary({
      messageId: 'm-unknown',
      channelId: 'ch-1',
      status: 'queued',
      recipients: ['alice'],
      resolveRecipientName: (peerId) => peerId,
    });

    expect(summary.status).toBe('pending');
  });
});

describe('buildMessageReceiptInfo', () => {
  test('projects summary into modal-friendly grouped receipt buckets', () => {
    const summary = buildMessageDeliverySummary({
      messageId: 'm-info',
      channelId: 'ch-1',
      status: 'delivered',
      recipients: ['alice', 'bob', 'carol'],
      ackedBy: ['alice'],
      ackedAt: { alice: 100 },
      readBy: ['bob'],
      readAt: { bob: 120 },
      custodyRecipientStates: [{ peerId: 'carol', state: 'delivered', at: 130 }],
      resolveRecipientName: (peerId) => `User ${peerId}`,
    });

    const info = buildMessageReceiptInfo(summary);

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
        { peerId: 'bob', name: 'User bob', state: 'read', at: 120, readAt: 120 },
        { peerId: 'carol', name: 'User carol', state: 'delivered', at: 130, deliveredAt: 130 },
      ],
      delivered: [
        { peerId: 'alice', name: 'User alice', at: 100 },
        { peerId: 'bob', name: 'User bob', at: 120 },
        { peerId: 'carol', name: 'User carol', at: 130 },
      ],
      read: [
        { peerId: 'bob', name: 'User bob', at: 120 },
      ],
      pending: [],
    });
  });
});
