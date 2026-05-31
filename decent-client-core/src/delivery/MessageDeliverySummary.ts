export type MessageDeliveryRecipientState = 'pending' | 'delivered' | 'acked' | 'read';

export interface MessageDeliverySummaryRecipient {
  peerId: string;
  name: string;
  state: MessageDeliveryRecipientState;
  deliveredAt?: number;
  ackedAt?: number;
  readAt?: number;
}

export interface MessageDeliverySummary {
  messageId: string;
  channelId: string;
  status: 'pending' | 'sent' | 'delivered' | 'read';
  acked: number;
  read: number;
  total: number;
  recipients: MessageDeliverySummaryRecipient[];
}

export interface MessageDeliveryCustodyRecipientState {
  peerId: string;
  state: 'pending' | 'delivered' | 'acknowledged' | 'read';
  at?: number;
}

export interface BuildMessageDeliverySummaryInput {
  messageId: string;
  channelId: string;
  status: string;
  recipients: string[];
  ackedBy?: string[];
  ackedAt?: Record<string, number>;
  readBy?: string[];
  readAt?: Record<string, number>;
  custodyRecipientStates?: MessageDeliveryCustodyRecipientState[];
  resolveRecipientName: (peerId: string) => string;
}

export interface MessageReceiptUser {
  peerId: string;
  name: string;
  at?: number;
}

export interface MessageReceiptRecipientState {
  peerId: string;
  name: string;
  state: MessageDeliveryRecipientState;
  at?: number;
  deliveredAt?: number;
  ackedAt?: number;
  readAt?: number;
}

export interface MessageDeliveryReceiptInfo {
  messageId: string;
  channelId: string;
  recipients: MessageReceiptUser[];
  recipientStates: MessageReceiptRecipientState[];
  delivered: MessageReceiptUser[];
  read: MessageReceiptUser[];
  pending: MessageReceiptUser[];
}

function normalizeDeliveryStatus(status: string): MessageDeliverySummary['status'] {
  if (status === 'pending' || status === 'sent' || status === 'delivered' || status === 'read') return status;
  return 'pending';
}

function resolveRecipientEventAt(recipient: MessageDeliverySummaryRecipient): number | undefined {
  if (recipient.state === 'read') return recipient.readAt ?? recipient.ackedAt;
  if (recipient.state === 'acked') return recipient.ackedAt;
  if (recipient.state === 'delivered') return recipient.deliveredAt;
  return undefined;
}

export function buildMessageDeliverySummary(input: BuildMessageDeliverySummaryInput): MessageDeliverySummary {
  const ackedSet = new Set<string>(Array.isArray(input.ackedBy) ? input.ackedBy : []);
  const readSet = new Set<string>(Array.isArray(input.readBy) ? input.readBy : []);
  const ackedAt = input.ackedAt || {};
  const readAt = input.readAt || {};
  const custodyStateByPeer = new Map(
    (input.custodyRecipientStates || []).map((recipient) => [recipient.peerId, recipient] as const),
  );

  const recipientStates: MessageDeliverySummaryRecipient[] = input.recipients.map((peerId) => {
    const custody = custodyStateByPeer.get(peerId);
    const custodyRead = custody?.state === 'read';
    const custodyAcked = custody?.state === 'acknowledged' || custody?.state === 'read';
    const custodyDelivered = custody?.state === 'delivered';
    const isRead = readSet.has(peerId) || custodyRead;
    const isAcked = ackedSet.has(peerId) || custodyAcked;
    const isDelivered = isAcked || custodyDelivered;

    const recipient: MessageDeliverySummaryRecipient = {
      peerId,
      name: input.resolveRecipientName(peerId),
      state: isRead ? 'read' : (isAcked ? 'acked' : (isDelivered ? 'delivered' : 'pending')),
    };

    const deliveredTimestamp = custodyDelivered ? custody?.at : undefined;
    const ackedTimestamp = ackedAt[peerId] ?? (custodyAcked ? custody?.at : undefined);
    const readTimestamp = readAt[peerId] ?? (custodyRead ? custody?.at : undefined);
    if (typeof deliveredTimestamp === 'number') recipient.deliveredAt = deliveredTimestamp;
    if (typeof ackedTimestamp === 'number') recipient.ackedAt = ackedTimestamp;
    if (typeof readTimestamp === 'number') recipient.readAt = readTimestamp;
    return recipient;
  });

  return {
    messageId: input.messageId,
    channelId: input.channelId,
    status: normalizeDeliveryStatus(input.status),
    acked: recipientStates.filter((recipient) => recipient.state === 'acked' || recipient.state === 'read').length,
    read: recipientStates.filter((recipient) => recipient.state === 'read').length,
    total: recipientStates.length,
    recipients: recipientStates,
  };
}

export function buildMessageReceiptInfo(summary: MessageDeliverySummary): MessageDeliveryReceiptInfo {
  const toUser = (recipient: MessageDeliverySummaryRecipient, at?: number): MessageReceiptUser => ({
    peerId: recipient.peerId,
    name: recipient.name,
    ...(typeof at === 'number' ? { at } : {}),
  });

  return {
    messageId: summary.messageId,
    channelId: summary.channelId,
    recipients: summary.recipients.map((recipient) => toUser(recipient)),
    recipientStates: summary.recipients.map((recipient) => ({
      peerId: recipient.peerId,
      name: recipient.name,
      state: recipient.state,
      ...(typeof resolveRecipientEventAt(recipient) === 'number' ? { at: resolveRecipientEventAt(recipient) } : {}),
      ...(typeof recipient.deliveredAt === 'number' ? { deliveredAt: recipient.deliveredAt } : {}),
      ...(typeof recipient.ackedAt === 'number' ? { ackedAt: recipient.ackedAt } : {}),
      ...(typeof recipient.readAt === 'number' ? { readAt: recipient.readAt } : {}),
    })),
    delivered: summary.recipients
      .filter((recipient) => recipient.state === 'delivered' || recipient.state === 'acked' || recipient.state === 'read')
      .map((recipient) => toUser(recipient, resolveRecipientEventAt(recipient))),
    read: summary.recipients
      .filter((recipient) => recipient.state === 'read')
      .map((recipient) => toUser(recipient, recipient.readAt)),
    pending: summary.recipients
      .filter((recipient) => recipient.state === 'pending')
      .map((recipient) => toUser(recipient)),
  };
}
