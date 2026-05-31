type UnknownRecord = Record<string, unknown>;

type DeliveryContract = 'direct-members-v1' | 'bounded-gossip-v1';

export interface WorkspaceStateSnapshotOptions {
  resolveDeliveryContract?: (channel: unknown) => DeliveryContract;
}

function asRecord(value: unknown): UnknownRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as UnknownRecord : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const normalized = asString(entry).trim();
    if (normalized) out.push(normalized);
  }
  out.sort();
  return out;
}

function encodeField(label: string, value: string): string {
  return `${label}=${encodeURIComponent(value)}`;
}

function defaultDeliveryContractResolver(channel: unknown): DeliveryContract {
  const normalized = asRecord(channel);
  const explicit = asString(normalized.deliveryContract).trim();
  if (explicit === 'direct-members-v1' || explicit === 'bounded-gossip-v1') {
    return explicit;
  }

  const type = asString(normalized.type).trim();
  const accessPolicy = asRecord(normalized.accessPolicy);
  if (type === 'channel' && asString(accessPolicy.mode).trim() === 'public-workspace') {
    return 'bounded-gossip-v1';
  }
  return 'direct-members-v1';
}

export function buildWorkspaceStateSnapshotForFingerprint(
  workspace: unknown,
  options?: WorkspaceStateSnapshotOptions,
): Record<string, unknown> {
  const normalized = asRecord(workspace);
  const resolveDeliveryContract = options?.resolveDeliveryContract ?? defaultDeliveryContractResolver;

  return {
    name: normalized.name,
    description: normalized.description,
    inviteCode: normalized.inviteCode,
    channels: Array.isArray(normalized.channels)
      ? normalized.channels.map((channel) => {
          const normalizedChannel = asRecord(channel);
          return {
            id: normalizedChannel.id,
            name: normalizedChannel.name,
            type: normalizedChannel.type,
            deliveryContract: resolveDeliveryContract(channel),
            members: Array.isArray(normalizedChannel.members) ? normalizedChannel.members : [],
          };
        })
      : [],
    members: Array.isArray(normalized.members)
      ? normalized.members.map((member) => {
          const normalizedMember = asRecord(member);
          return {
            peerId: normalizedMember.peerId,
            alias: normalizedMember.alias,
            role: normalizedMember.role,
            isBot: normalizedMember.isBot === true,
            allowWorkspaceDMs: normalizedMember.allowWorkspaceDMs !== false,
          };
        })
      : [],
    bans: Array.isArray(normalized.bans)
      ? normalized.bans.map((ban) => {
          const normalizedBan = asRecord(ban);
          return {
            peerId: normalizedBan.peerId,
            bannedAt: normalizedBan.bannedAt,
          };
        })
      : [],
  };
}

export function buildWorkspaceStateFingerprint(workspaceId: string, sync: unknown): string {
  const payload = asRecord(sync);

  const channels = Array.isArray(payload.channels)
    ? payload.channels.map((entry) => {
      const channel = asRecord(entry);
      const members = stringList(channel.members).join(',');
      return [
        asString(channel.id).trim(),
        asString(channel.name).trim(),
        asString(channel.type).trim(),
        members,
      ].join('|');
    })
    : [];
  channels.sort();

  const members = Array.isArray(payload.members)
    ? payload.members.map((entry) => {
      const member = asRecord(entry);
      return [
        asString(member.peerId).trim(),
        asString(member.alias).trim(),
        asString(member.role).trim(),
        member.isBot === true ? '1' : '0',
        member.allowWorkspaceDMs === false ? '0' : '1',
      ].join('|');
    })
    : [];
  members.sort();

  const bans = Array.isArray(payload.bans)
    ? payload.bans.map((entry) => {
      const ban = asRecord(entry);
      return [
        asString(ban.peerId).trim(),
        String(Number.isFinite(ban.bannedAt) ? Number(ban.bannedAt) : 0),
      ].join('|');
    })
    : [];
  bans.sort();

  return [
    encodeField('ws', workspaceId),
    encodeField('name', asString(payload.name).trim()),
    encodeField('desc', asString(payload.description).trim()),
    encodeField('invite', asString(payload.inviteCode).trim()),
    encodeField('channels', channels.join(';')),
    encodeField('members', members.join(';')),
    encodeField('bans', bans.join(';')),
  ].join('&');
}

interface SeenEntry {
  fingerprint: string;
  seenAt: number;
}

export class WorkspaceStateSyncDeduper {
  private readonly seen = new Map<string, SeenEntry>();

  constructor(private readonly cooldownMs: number) {}

  shouldProcess(key: string, _peerId: string, fingerprint: string, nowMs = Date.now()): boolean {
    const existing = this.seen.get(key);
    if (
      existing
      && existing.fingerprint === fingerprint
      && nowMs - existing.seenAt < this.cooldownMs
    ) {
      return false;
    }

    this.seen.set(key, { fingerprint, seenAt: nowMs });
    if (this.seen.size > 2048) this.prune(nowMs);
    return true;
  }

  clear(): void {
    this.seen.clear();
  }

  private prune(nowMs: number): void {
    for (const [key, entry] of this.seen) {
      if (nowMs - entry.seenAt >= this.cooldownMs * 4) {
        this.seen.delete(key);
      }
    }
  }
}
