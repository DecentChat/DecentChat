import { describe, expect, test } from 'bun:test';
import type { InviteData } from '@decentchat/protocol';
import {
  buildInviteJoinUrl,
  buildInviteUsageStorageKey,
  createInviteId,
  hasAlreadyJoinedWorkspace,
  hasInviteReachedMaxUses,
  parseInviteSignalingServer,
  resolveInviteWebDomain,
} from '../src/invite/InviteFlow';

const BASE_INVITE_DATA: InviteData = {
  host: 'signal.example.com',
  port: 9000,
  inviteCode: 'INV12345',
  secure: false,
  path: '/peerjs',
  fallbackServers: [],
  turnServers: [],
};

describe('parseInviteSignalingServer', () => {
  test('parses secure signaling URLs and applies default secure port', () => {
    expect(parseInviteSignalingServer('wss://signal.example.com/custom')).toEqual({
      host: 'signal.example.com',
      port: 443,
      secure: true,
      path: '/custom',
    });
  });

  test('parses explicit ws port and applies default path', () => {
    expect(parseInviteSignalingServer('ws://localhost:9000')).toEqual({
      host: 'localhost',
      port: 9000,
      secure: false,
      path: '/peerjs',
    });
  });

  test('throws on invalid signaling URL', () => {
    expect(() => parseInviteSignalingServer('not-a-url')).toThrow('Invalid signaling URL: not-a-url');
  });
});

describe('createInviteId', () => {
  test('strips UUID separators and returns 12-char invite id', () => {
    const inviteId = createInviteId(() => '123e4567-e89b-12d3-a456-426614174000'); // pragma: allowlist secret
    expect(inviteId).toBe('123e4567e89b'); // pragma: allowlist secret
  });
});

describe('invite usage and dedup helpers', () => {
  test('builds stable invite usage storage key', () => {
    expect(buildInviteUsageStorageKey('ABCD1234')).toBe('invite-usage:ABCD1234');
  });

  test('checks max-use threshold only for finite positive limits', () => {
    expect(hasInviteReachedMaxUses(3, 2)).toBe(false);
    expect(hasInviteReachedMaxUses(3, 3)).toBe(true);
    expect(hasInviteReachedMaxUses(undefined, 99)).toBe(false);
    expect(hasInviteReachedMaxUses(0, 99)).toBe(false);
  });

  test('detects already-joined membership from workspace members', () => {
    expect(hasAlreadyJoinedWorkspace({ members: [{ peerId: 'alice' }, { peerId: 'bob' }] }, 'bob')).toBe(true);
    expect(hasAlreadyJoinedWorkspace({ members: [{ peerId: 'alice' }] }, 'carol')).toBe(false);
  });
});

describe('invite URL construction', () => {
  test('resolves localhost web domain and rewrites scheme to http', () => {
    const { webDomain, isLocal } = resolveInviteWebDomain({ hostname: 'localhost', port: '5173' });
    expect(webDomain).toBe('localhost:5173');
    expect(isLocal).toBe(true);

    const url = buildInviteJoinUrl(BASE_INVITE_DATA, { hostname: 'localhost', port: '5173' });
    expect(url.startsWith('http://localhost:5173/join/INV12345?')).toBe(true);
    expect(url).toContain('signal=signal.example.com%3A9000');
  });

  test('uses production domain + https outside local hostnames', () => {
    const { webDomain, isLocal } = resolveInviteWebDomain({ hostname: 'decentchat.app', port: '' }, 'chat.example');
    expect(webDomain).toBe('chat.example');
    expect(isLocal).toBe(false);

    const url = buildInviteJoinUrl(BASE_INVITE_DATA, { hostname: 'decentchat.app', port: '' }, 'chat.example');
    expect(url.startsWith('https://chat.example/join/INV12345?')).toBe(true);
  });
});
