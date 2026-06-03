import { describe, expect, mock, test } from 'bun:test';
import { InviteURI } from '@decentchat/protocol';

// ---------------------------------------------------------------------------
// Regression suite for JOIN-HERMES-SUCCESS-MISDETECT.
//
// joinWorkspaceWithRetry() used to treat joinWorkspace() not throwing as
// "success" and return. But joinWorkspace() was fire-and-forget: it connected
// the transport, called syncProtocol.requestJoin(), and resolved immediately —
// it NEVER awaited a join-accepted/join-rejected response. The only handling of
// join-rejected was a log line: no rollback, no signal to the retry loop.
//
//   (a) a PERMANENTLY rejected invite (revoked / expired / banned) looked
//       identical to a successful join: the loop "succeeded" on attempt 1.
//   (b) a LOST join-accepted left the agent believing it joined while never
//       becoming a member — a silent half-joined dead-end.
//
// The fix: joinWorkspace awaits the real outcome (with a timeout); on
// join-rejected it records a terminal failure and stops retries; on a lost
// join-accepted it re-issues the request within the retry budget.
//
// These build the peer via Object.create(prototype) + manual field wiring so
// the test does not require the node-datachannel native binary.
// ---------------------------------------------------------------------------

function makeInviteUri(peerId: string, workspaceId: string): string {
  return InviteURI.encode({
    host: 'signal.example',
    port: 443,
    inviteCode: 'invite-code-123',
    secure: true,
    path: '/peerjs',
    fallbackServers: [],
    turnServers: [],
    peerId,
    workspaceId,
    inviteId: 'invite-abc',
  });
}

async function makePeer() {
  const { DecentChatNodePeer } = await import(`../src/peer/DecentChatNodePeer.js?real=${Date.now()}`);
  const warn = mock((_line: string) => {});
  const info = mock((_line: string) => {});

  const peer = Object.create((DecentChatNodePeer as any).prototype) as any;
  peer.destroyed = false;
  peer.myPeerId = 'bot-self';
  peer.myPublicKey = 'bot-pub';
  peer.opts = {
    account: { alias: 'JoinBot' },
    log: { info, debug: () => {}, warn, error: () => {} },
  };
  // Instance-field maps that the constructor would normally create but
  // Object.create() bypasses.
  peer.lastJoinResultByWorkspace = new Map();
  peer.permanentlyRejectedInvites = new Set();
  peer.pendingJoinResolvers = new Map();
  peer.pendingJoinInviterContext = new Map();

  const workspaces = new Map<string, any>();
  peer.workspaceManager = {
    getWorkspace: (id: string) => workspaces.get(id),
    getAllWorkspaces: () => [...workspaces.values()],
  };

  return { peer, DecentChatNodePeer, warn, info };
}

describe('Hermes invite-join failure detection (JOIN-HERMES-SUCCESS-MISDETECT)', () => {
  test('permanent rejection: stops retrying and records a terminal failure', async () => {
    const { peer, warn } = await makePeer();

    const inviterPeerId = 'inviter-peer';
    const workspaceId = 'ws-permanently-revoked';
    const inviteUri = makeInviteUri(inviterPeerId, workspaceId);

    let requestJoinCalls = 0;
    peer.transport = {
      connect: async () => true,
      getConnectedPeers: () => [],
      send: () => true,
      destroy: () => {},
    };
    // requestJoin synchronously delivers a *permanent* rejection through the
    // REAL join-rejected handling path (handleSyncEvent case 'join-rejected').
    peer.syncProtocol = {
      requestJoin: (_target: string, _code: string, _member: unknown, _inviteId?: string) => {
        requestJoinCalls += 1;
        void peer.handleSyncEvent({
          type: 'join-rejected',
          reason: 'This invite link has been revoked by an admin',
        });
      },
    };

    const start = Date.now();
    const realSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
    try {
      await peer.joinWorkspaceWithRetry(inviteUri, null, 3);
    } finally {
      (globalThis as any).setTimeout = realSetTimeout;
    }
    const elapsed = Date.now() - start;

    // The workspace was NEVER imported (rejection => no membership).
    expect(peer.workspaceManager.getWorkspace(workspaceId)).toBeUndefined();

    // A permanent rejection stops the loop after a single request.
    expect(requestJoinCalls).toBe(1);
    expect(elapsed).toBeLessThan(2000);

    // The rejection was surfaced (logged) AND recorded as a terminal result.
    const warnLines = warn.mock.calls.map(([l]: [string]) => String(l));
    expect(warnLines.some((l) => l.includes('join REJECTED'))).toBeTrue();

    expect(peer.lastJoinResultByWorkspace.get(workspaceId)?.status).toBe('rejected');
    expect(peer.permanentlyRejectedInvites.has('invite-abc')).toBeTrue();

    // A later invite-scan must not re-attempt the dead invite.
    expect(
      peer.shouldAttemptInviteJoin({ peerId: inviterPeerId, workspaceId, inviteId: 'invite-abc' }),
    ).toBeFalse();
  });

  test('lost join-accepted: retry loop re-issues the request within its budget', async () => {
    const { peer } = await makePeer();

    const inviterPeerId = 'inviter-peer-2';
    const workspaceId = 'ws-lost-accept';
    const inviteUri = makeInviteUri(inviterPeerId, workspaceId);

    let requestJoinCalls = 0;
    peer.transport = {
      connect: async () => true,
      getConnectedPeers: () => [],
      send: () => true,
      destroy: () => {},
    };
    // requestJoin sends, but the join-accepted is LOST — nothing comes back, so
    // awaitJoinOutcome resolves 'timeout' (its internal fallback timer fires).
    peer.syncProtocol = {
      requestJoin: () => {
        requestJoinCalls += 1;
      },
    };

    const realSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
    try {
      await peer.joinWorkspaceWithRetry(inviteUri, null, 3);
    } finally {
      (globalThis as any).setTimeout = realSetTimeout;
    }

    // Membership was never established.
    expect(peer.workspaceManager.getWorkspace(workspaceId)).toBeUndefined();

    // joinWorkspace awaits a join-accepted with a timeout; on timeout the retry
    // loop re-issues the request. So requestJoin fires more than once across the
    // configured attempts instead of a silent half-joined dead-end.
    expect(requestJoinCalls).toBeGreaterThan(1);
  });

  test('successful join-accepted resolves immediately and is recorded as accepted', async () => {
    const { peer } = await makePeer();

    const inviterPeerId = 'inviter-peer-3';
    const workspaceId = 'ws-accepted';
    const inviteUri = makeInviteUri(inviterPeerId, workspaceId);

    let requestJoinCalls = 0;
    peer.transport = {
      connect: async () => true,
      getConnectedPeers: () => [],
      send: () => true,
      destroy: () => {},
    };
    // Stub the manifest/persist side-effects that handleSyncEvent's
    // workspace-joined branch touches so we exercise only the join-detection path.
    peer.persistWorkspaces = () => {};
    peer.recordManifestDomain = () => {};
    peer.syncProtocol = {
      requestJoin: () => {
        requestJoinCalls += 1;
        // Deliver an authoritative workspace-joined (accept) synchronously.
        void peer.handleSyncEvent({
          type: 'workspace-joined',
          workspace: {
            id: workspaceId,
            name: 'Team',
            members: [],
            channels: [],
            inviteCode: 'invite-code-123',
            createdBy: inviterPeerId,
            createdAt: Date.now(),
          },
          messageHistory: {},
        });
      },
    };

    const realSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
    try {
      await peer.joinWorkspaceWithRetry(inviteUri, null, 3);
    } finally {
      (globalThis as any).setTimeout = realSetTimeout;
    }

    // Exactly one request — accept resolves the join, no retries.
    expect(requestJoinCalls).toBe(1);
    expect(peer.lastJoinResultByWorkspace.get(workspaceId)?.status).toBe('accepted');
  });

  test('expired invite is terminal: no request sent, invite marked dead', async () => {
    const { peer } = await makePeer();

    const inviterPeerId = 'inviter-peer-4';
    const workspaceId = 'ws-expired';
    const inviteUri = InviteURI.encode({
      host: 'signal.example',
      port: 443,
      inviteCode: 'invite-code-123',
      secure: true,
      path: '/peerjs',
      fallbackServers: [],
      turnServers: [],
      peerId: inviterPeerId,
      workspaceId,
      inviteId: 'invite-abc',
      expiresAt: Date.now() - 1_000,
    });

    let requestJoinCalls = 0;
    peer.transport = {
      connect: async () => true,
      getConnectedPeers: () => [],
      send: () => true,
      destroy: () => {},
    };
    peer.syncProtocol = { requestJoin: () => { requestJoinCalls += 1; } };

    const realSetTimeout = globalThis.setTimeout;
    (globalThis as any).setTimeout = ((fn: () => void) => realSetTimeout(fn, 0)) as typeof setTimeout;
    try {
      await peer.joinWorkspaceWithRetry(inviteUri, null, 3);
    } finally {
      (globalThis as any).setTimeout = realSetTimeout;
    }

    // Expired invites never even send a request, and are marked permanently dead.
    expect(requestJoinCalls).toBe(0);
    expect(peer.permanentlyRejectedInvites.has('invite-abc')).toBeTrue();
    expect(peer.shouldAttemptInviteJoin({ peerId: inviterPeerId, workspaceId, inviteId: 'invite-abc' })).toBeFalse();
  });
});
