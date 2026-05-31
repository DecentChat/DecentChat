import { InviteURI } from '@decentchat/protocol';
import type { InviteData } from '@decentchat/protocol';

export interface ParsedInviteSignalingServer {
  host: string;
  port: number;
  secure: boolean;
  path: string;
}

export interface InviteUrlLocation {
  hostname: string;
  port?: string | number | null;
}

export interface WorkspaceMemberLike {
  peerId?: string | null;
}

export interface WorkspaceMembershipLike {
  members?: WorkspaceMemberLike[];
}

export function parseInviteSignalingServer(url: string): ParsedInviteSignalingServer {
  const match = url.match(/^(wss?):\/\/([^:/]+)(?::(\d+))?(\/.*)?$/);
  if (!match) {
    throw new Error(`Invalid signaling URL: ${url}`);
  }

  const [, protocol, host, portStr, path] = match;
  const secure = protocol === 'wss';
  const port = portStr ? Number.parseInt(portStr, 10) : (secure ? 443 : 80);

  return {
    host,
    port,
    secure,
    path: path || '/peerjs',
  };
}

export function createInviteId(
  randomUUID: () => string = () => crypto.randomUUID(),
): string {
  return randomUUID().replace(/-/g, '').slice(0, 12);
}

export function buildInviteUsageStorageKey(inviteCode: string): string {
  return `invite-usage:${inviteCode}`;
}

export function hasInviteReachedMaxUses(maxUses: number | undefined, currentUses: number): boolean {
  return typeof maxUses === 'number' && maxUses > 0 && currentUses >= maxUses;
}

export function hasAlreadyJoinedWorkspace(
  workspace: WorkspaceMembershipLike | null | undefined,
  myPeerId: string,
): boolean {
  if (!workspace || !Array.isArray(workspace.members) || !myPeerId) return false;
  return workspace.members.some((member) => member?.peerId === myPeerId);
}

export function resolveInviteWebDomain(
  location: InviteUrlLocation,
  productionDomain = 'decentchat.app',
): { webDomain: string; isLocal: boolean } {
  const isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1';
  if (!isLocal) {
    return { webDomain: productionDomain, isLocal: false };
  }

  const port = location.port === undefined || location.port === null
    ? ''
    : String(location.port);
  return {
    webDomain: `${location.hostname}:${port}`,
    isLocal: true,
  };
}

export function buildInviteJoinUrl(
  inviteData: InviteData,
  location: InviteUrlLocation,
  productionDomain = 'decentchat.app',
): string {
  const { webDomain, isLocal } = resolveInviteWebDomain(location, productionDomain);
  const url = InviteURI.encode(inviteData, webDomain);
  return isLocal ? url.replace('https://', 'http://') : url;
}
