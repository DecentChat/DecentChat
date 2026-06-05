interface MessageLike {
  id?: unknown;
  channelId?: unknown;
  senderId?: unknown;
  content?: unknown;
  timestamp?: unknown;
  type?: unknown;
  threadId?: unknown;
  prevHash?: unknown;
  vectorClock?: unknown;
}

export interface NegentropyStateItem {
  id: string;
  timestamp: number;
}

export interface NegentropyDiff {
  need?: unknown;
  excess?: unknown;
}

export interface SyncWireMessage {
  id: string;
  channelId: string;
  senderId: string;
  content: unknown;
  timestamp: number;
  type: 'text' | 'file' | 'system';
  threadId?: string;
  prevHash: string;
  vectorClock?: unknown;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asTimestamp(value: unknown): number {
  const normalized = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(normalized) ? normalized : 0;
}

function asType(value: unknown): 'text' | 'file' | 'system' {
  if (value === 'file' || value === 'system') return value;
  return 'text';
}

function normalizeIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const normalized = asString(entry).trim();
    if (normalized) out.push(normalized);
  }
  return out;
}

export function buildNegentropyStateSet(messages: readonly MessageLike[]): NegentropyStateItem[] {
  const items: NegentropyStateItem[] = [];
  for (const message of messages) {
    const id = asString(message.id).trim();
    if (!id) continue;
    items.push({
      id,
      timestamp: asTimestamp(message.timestamp),
    });
  }
  return items;
}

export function toSyncWireMessage(message: MessageLike): SyncWireMessage {
  const id = asString(message.id);
  const channelId = asString(message.channelId);
  const senderId = asString(message.senderId);
  const threadId = asString(message.threadId) || undefined;

  return {
    id,
    channelId,
    senderId,
    content: message.content,
    timestamp: asTimestamp(message.timestamp),
    type: asType(message.type),
    threadId,
    prevHash: asString(message.prevHash),
    vectorClock: message.vectorClock,
  };
}

export function resolveNegentropyDiff(
  localMessages: readonly MessageLike[],
  diff: NegentropyDiff,
): { missingIds: string[]; excessMessages: SyncWireMessage[] } {
  const missingIds = normalizeIdList(diff.need);
  const excessIds = new Set(normalizeIdList(diff.excess));
  if (excessIds.size === 0) {
    return { missingIds, excessMessages: [] };
  }

  const excessMessages: SyncWireMessage[] = [];
  for (const message of localMessages) {
    const id = asString(message.id);
    if (!excessIds.has(id)) continue;
    excessMessages.push(toSyncWireMessage(message));
  }

  return { missingIds, excessMessages };
}

export function buildRequestedSyncMessages(
  localMessages: readonly MessageLike[],
  requestedIds: unknown,
): SyncWireMessage[] {
  const requested = new Set(normalizeIdList(requestedIds));
  if (requested.size === 0) return [];

  const matches = localMessages.filter((message) => requested.has(asString(message.id)));
  matches.sort((a, b) => asTimestamp(a.timestamp) - asTimestamp(b.timestamp));
  return matches.map((message) => toSyncWireMessage(message));
}

/** Outcome of reconciling a single channel during a Negentropy sync pass. */
export interface ChannelSyncOutcome {
  channelId: string;
  /** Ids the remote peer should send us. */
  missingIds?: readonly string[];
  /** Messages the remote peer is missing and we should proactively push. */
  excessMessages?: readonly SyncWireMessage[];
  /** Set when this channel's reconcile timed out / rejected. */
  error?: unknown;
}

export interface AccumulatedChannelSync {
  /** Per-channel ids to fetch — only channels with at least one missing id. */
  messageIdsByChannel: Record<string, string[]>;
  /** Flat list of messages to proactively push to the remote. */
  pushMessages: SyncWireMessage[];
  /** Channels whose reconcile failed, for logging / fallback decisions. */
  failures: { channelId: string; error: unknown }[];
}

/**
 * Combine per-channel reconcile outcomes into the aggregate fetch-request +
 * proactive-push payloads. Channels that failed (timeout/rejection) are skipped
 * and surfaced via `failures` so a single bad channel cannot abort delivery for
 * the channels that succeeded.
 */
export function accumulateChannelSyncResults(
  outcomes: readonly ChannelSyncOutcome[],
): AccumulatedChannelSync {
  const messageIdsByChannel: Record<string, string[]> = {};
  const pushMessages: SyncWireMessage[] = [];
  const failures: { channelId: string; error: unknown }[] = [];

  for (const outcome of outcomes) {
    if (outcome.error !== undefined) {
      failures.push({ channelId: outcome.channelId, error: outcome.error });
      continue;
    }
    const missingIds = normalizeIdList(outcome.missingIds);
    if (missingIds.length > 0) {
      messageIdsByChannel[outcome.channelId] = missingIds;
    }
    if (outcome.excessMessages && outcome.excessMessages.length > 0) {
      pushMessages.push(...outcome.excessMessages);
    }
  }

  return { messageIdsByChannel, pushMessages, failures };
}
