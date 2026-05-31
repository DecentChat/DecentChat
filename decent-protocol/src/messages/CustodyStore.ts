import { OfflineQueue } from './OfflineQueue';
import type {
  CustodyEnvelope,
  CustodyEnvelopeInput,
  CustodyMessageDeliverySummary,
  CustodyMessageRecipientDeliveryState,
  CustodyMessageRecipientStatus,
  CustodyRecipientSummary,
  CustodyReconciliationResult,
  CustodySyncSummary,
  DeliveryReceipt,
  SyncDomain,
} from './CustodyTypes';

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

type SaveReceiptFn = (receipt: DeliveryReceipt) => Promise<void>;
type LoadReceiptsFn = (recipientPeerId: string) => Promise<DeliveryReceipt[]>;

export class CustodyStore {
  private readonly receiptLog = new Map<string, DeliveryReceipt[]>();
  private saveReceiptFn?: SaveReceiptFn;
  private loadReceiptsFn?: LoadReceiptsFn;

  constructor(
    private readonly queue: OfflineQueue = new OfflineQueue({ maxAgeMs: DEFAULT_TTL_MS }),
  ) {}

  get offlineQueue(): OfflineQueue {
    return this.queue;
  }

  setReceiptPersistence(save: SaveReceiptFn, load: LoadReceiptsFn): void {
    this.saveReceiptFn = save;
    this.loadReceiptsFn = load;
  }

  async storeEnvelope(input: CustodyEnvelopeInput): Promise<CustodyEnvelope> {
    const envelope = this.normalizeEnvelope(input);
    for (const peerId of envelope.recipientPeerIds) {
      await this.queue.enqueueEnvelope(peerId, envelope);
    }
    return envelope;
  }

  async getPendingForRecipient(recipientPeerId: string): Promise<CustodyEnvelope[]> {
    const queued = await this.queue.getQueued(recipientPeerId);
    return queued
      .map((item) => item.data as CustodyEnvelope)
      .filter((item): item is CustodyEnvelope => this.isValidActiveEnvelope(item));
  }

  async listAllForRecipient(recipientPeerId: string): Promise<CustodyEnvelope[]> {
    const queued = await this.queue.listQueued(recipientPeerId);
    return queued
      .map((item) => item.data as CustodyEnvelope)
      .filter((item): item is CustodyEnvelope => this.isValidActiveEnvelope(item));
  }

  async markDelivered(recipientPeerId: string, envelopeId: string, receipt?: DeliveryReceipt): Promise<boolean> {
    const normalized = receipt ? this.normalizeReceipt(recipientPeerId, receipt) : undefined;
    const marked = await this.queue.markDeliveredEnvelope(recipientPeerId, envelopeId, normalized);
    if (marked && normalized) {
      await this.recordReceipt(normalized);
    }
    return marked;
  }

  async acknowledge(recipientPeerId: string, envelopeId: string, receipt?: DeliveryReceipt): Promise<boolean> {
    const normalized = receipt ? this.normalizeReceipt(recipientPeerId, receipt) : undefined;
    const acked = await this.queue.acknowledgeEnvelope(recipientPeerId, envelopeId, normalized);
    if (acked && normalized) {
      await this.recordReceipt(normalized);
    }
    return acked;
  }

  async applyReceipt(recipientPeerId: string, receipt: DeliveryReceipt): Promise<boolean> {
    const normalized = this.normalizeReceipt(recipientPeerId, receipt);
    const applied = await this.queue.applyReceipt(recipientPeerId, normalized);
    if (applied) {
      await this.recordReceipt(normalized);
    }
    return applied;
  }

  async recordReceipt(receipt: DeliveryReceipt): Promise<void> {
    const existing = this.receiptLog.get(receipt.recipientPeerId) || [];
    if (!existing.some((entry) => entry.receiptId === receipt.receiptId)) {
      existing.push(receipt);
      existing.sort((a, b) => a.timestamp - b.timestamp || a.receiptId.localeCompare(b.receiptId));
      this.receiptLog.set(receipt.recipientPeerId, existing);
    }
    await this.saveReceiptFn?.(receipt);
  }

  async getReceipts(recipientPeerId: string): Promise<DeliveryReceipt[]> {
    if (this.loadReceiptsFn) {
      const receipts = await this.loadReceiptsFn(recipientPeerId);
      this.receiptLog.set(recipientPeerId, [...receipts]);
      return receipts;
    }
    return [...(this.receiptLog.get(recipientPeerId) || [])];
  }

  getMessageRecipientDeliveryState(opId: string, recipientPeerIds: string[]): CustodyMessageRecipientStatus[] {
    const normalizedRecipients = this.normalizeRecipientPeerIds(recipientPeerIds);

    return normalizedRecipients.map((peerId) => {
      const receipts = this.receiptLog.get(peerId) || [];
      const bestReceipt = this.pickBestReceiptForMessage(
        receipts.filter((receipt) => receipt.opId === opId),
      );

      if (!bestReceipt) {
        return { peerId, state: 'pending' };
      }

      return {
        peerId,
        state: this.mapReceiptKindToRecipientState(bestReceipt.kind),
        receiptKind: bestReceipt.kind,
        receiptId: bestReceipt.receiptId,
        at: bestReceipt.timestamp,
      };
    });
  }

  async buildMessageDeliverySummary(opId: string, recipientPeerIds: string[]): Promise<CustodyMessageDeliverySummary> {
    const normalizedRecipients = this.normalizeRecipientPeerIds(recipientPeerIds);
    await Promise.all(normalizedRecipients.map((peerId) => this.getReceipts(peerId)));
    const recipients = this.getMessageRecipientDeliveryState(opId, normalizedRecipients);
    return this.toMessageDeliverySummary(opId, recipients);
  }

  async buildRecipientSummary(recipientPeerId: string): Promise<CustodyRecipientSummary> {
    const envelopes = await this.listAllForRecipient(recipientPeerId);
    const byDomain: Partial<Record<SyncDomain, number>> = {};

    let minCreatedAt: number | undefined;
    let maxCreatedAt: number | undefined;

    for (const envelope of envelopes) {
      byDomain[envelope.domain] = (byDomain[envelope.domain] ?? 0) + 1;
      minCreatedAt = minCreatedAt === undefined ? envelope.createdAt : Math.min(minCreatedAt, envelope.createdAt);
      maxCreatedAt = maxCreatedAt === undefined ? envelope.createdAt : Math.max(maxCreatedAt, envelope.createdAt);
    }

    const sorted = [...envelopes].sort((a, b) => a.createdAt - b.createdAt || a.envelopeId.localeCompare(b.envelopeId));

    return {
      recipientPeerId,
      count: envelopes.length,
      envelopeIds: sorted.map((envelope) => envelope.envelopeId),
      opIds: sorted.map((envelope) => envelope.opId),
      byDomain,
      minCreatedAt,
      maxCreatedAt,
      latestEnvelopeId: sorted.length > 0 ? sorted[sorted.length - 1].envelopeId : undefined,
    };
  }

  async buildSyncSummary(recipientPeerId: string): Promise<CustodySyncSummary> {
    const queueSummary = await this.queue.getSyncSummary(recipientPeerId);
    const receipts = await this.getReceipts(recipientPeerId);

    return {
      ...queueSummary,
      pendingReceiptCount: Math.max(queueSummary.pendingReceiptCount, queueSummary.deliverableCount - receipts.length),
      lastReceiptAt: receipts.length > 0
        ? receipts[receipts.length - 1].timestamp
        : queueSummary.lastReceiptAt,
    };
  }

  async reconcileRecipientSummary(
    recipientPeerId: string,
    remoteSummary: Pick<CustodyRecipientSummary, 'envelopeIds'>,
  ): Promise<CustodyReconciliationResult> {
    const localSummary = await this.buildRecipientSummary(recipientPeerId);
    const localSet = new Set(localSummary.envelopeIds);
    const remoteSet = new Set(remoteSummary.envelopeIds);

    return {
      missingEnvelopeIds: [...localSet].filter((id) => !remoteSet.has(id)),
      extraEnvelopeIds: [...remoteSet].filter((id) => !localSet.has(id)),
    };
  }

  private pickBestReceiptForMessage(receipts: DeliveryReceipt[]): DeliveryReceipt | undefined {
    if (receipts.length === 0) return undefined;

    return [...receipts].sort((a, b) => {
      const statePriority = this.getReceiptStatePriority(b.kind) - this.getReceiptStatePriority(a.kind);
      if (statePriority !== 0) return statePriority;
      return b.timestamp - a.timestamp || b.receiptId.localeCompare(a.receiptId);
    })[0];
  }

  private getReceiptStatePriority(kind: DeliveryReceipt['kind']): number {
    if (kind === 'read') return 3;
    if (kind === 'acknowledged') return 2;
    if (kind === 'delivered') return 1;
    return 0;
  }

  private mapReceiptKindToRecipientState(kind: DeliveryReceipt['kind']): CustodyMessageRecipientDeliveryState {
    if (kind === 'read') return 'read';
    if (kind === 'acknowledged') return 'acknowledged';
    if (kind === 'delivered' || kind === 'stored') return 'delivered';
    return 'pending';
  }

  private normalizeRecipientPeerIds(recipientPeerIds: string[]): string[] {
    return Array.from(new Set(
      (recipientPeerIds || []).filter((peerId): peerId is string => typeof peerId === 'string' && peerId.length > 0),
    ));
  }

  private toMessageDeliverySummary(
    opId: string,
    recipients: CustodyMessageRecipientStatus[],
  ): CustodyMessageDeliverySummary {
    const acked = recipients.filter((recipient) => recipient.state === 'acknowledged' || recipient.state === 'read').length;
    const read = recipients.filter((recipient) => recipient.state === 'read').length;
    const delivered = recipients.filter((recipient) => recipient.state !== 'pending').length;
    const pending = recipients.length - delivered;

    return {
      opId,
      acked,
      read,
      delivered,
      pending,
      total: recipients.length,
      recipients,
    };
  }

  private normalizeEnvelope(input: CustodyEnvelopeInput): CustodyEnvelope {
    const createdAt = input.createdAt ?? Date.now();
    const expiresAt = input.expiresAt ?? (createdAt + (input.ttlMs ?? DEFAULT_TTL_MS));

    return {
      envelopeId: input.envelopeId ?? crypto.randomUUID(),
      opId: input.opId,
      recipientPeerIds: [...new Set(input.recipientPeerIds)],
      workspaceId: input.workspaceId,
      ...(input.channelId ? { channelId: input.channelId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      domain: input.domain ?? 'channel-message',
      ciphertext: input.ciphertext,
      ...(input.contentHash ? { contentHash: input.contentHash } : {}),
      createdAt,
      expiresAt,
      ...(input.custodyOwnerPeerId ? { custodyOwnerPeerId: input.custodyOwnerPeerId } : {}),
      replicationClass: input.replicationClass ?? 'standard',
      deliveryState: input.deliveryState ?? 'stored',
      ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
    };
  }

  private normalizeReceipt(recipientPeerId: string, receipt: DeliveryReceipt): DeliveryReceipt {
    if (receipt.recipientPeerId === recipientPeerId) return receipt;
    return {
      ...receipt,
      recipientPeerId,
      metadata: {
        ...(receipt.metadata || {}),
        originalRecipientPeerId: receipt.recipientPeerId,
      },
    };
  }

  private isValidActiveEnvelope(value: unknown): value is CustodyEnvelope {
    return this.isCustodyEnvelope(value) && !this.isEnvelopeExpired(value);
  }

  private isEnvelopeExpired(envelope: CustodyEnvelope): boolean {
    return Number.isFinite(envelope.expiresAt) && Date.now() >= envelope.expiresAt;
  }

  private isCustodyEnvelope(value: unknown): value is CustodyEnvelope {
    if (!value || typeof value !== 'object') return false;
    const v = value as Partial<CustodyEnvelope>;
    return typeof v.envelopeId === 'string'
      && v.envelopeId.length > 0
      && typeof v.opId === 'string'
      && v.opId.length > 0
      && Array.isArray(v.recipientPeerIds)
      && v.recipientPeerIds.length > 0
      && v.recipientPeerIds.every((peerId) => typeof peerId === 'string' && peerId.length > 0)
      && typeof v.workspaceId === 'string'
      && v.workspaceId.length > 0
      && typeof v.domain === 'string'
      && v.domain.length > 0;
  }
}
