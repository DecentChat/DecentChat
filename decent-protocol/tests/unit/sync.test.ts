/**
 * SyncProtocol tests — P2P workspace synchronization
 *
 * Simulates two peers exchanging sync messages without any network.
 * Each peer has their own WorkspaceManager + MessageStore + SyncProtocol.
 */

import { describe, test, expect, beforeEach } from 'bun:test';
import { SyncProtocol, SyncEvent } from '../../src/workspace/SyncProtocol';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager';
import { MessageStore } from '../../src/messages/MessageStore';

/**
 * Creates a simulated peer with its own managers and sync protocol.
 * Messages sent by this peer are captured in `outbox` for manual delivery.
 */
function createPeer(peerId: string) {
  const wm = new WorkspaceManager();
  const ms = new MessageStore();
  const events: SyncEvent[] = [];
  const outbox: { to: string; data: any }[] = [];

  const sendFn = (targetPeerId: string, data: any) => {
    outbox.push({ to: targetPeerId, data });
    return true;
  };

  const onEvent = (event: SyncEvent) => {
    events.push(event);
  };

  const sync = new SyncProtocol(wm, ms, sendFn, onEvent, peerId);

  return { peerId, wm, ms, sync, events, outbox };
}

/**
 * Deliver all messages from one peer's outbox to another peer's sync handler
 */
async function deliver(from: ReturnType<typeof createPeer>, to: ReturnType<typeof createPeer>) {
  const toDeliver: typeof from.outbox = [];
  const remaining: typeof from.outbox = [];

  for (const msg of from.outbox) {
    if (msg.to === to.peerId && msg.data.type === 'workspace-sync') {
      toDeliver.push(msg);
    } else {
      remaining.push(msg);
    }
  }

  from.outbox.length = 0;
  from.outbox.push(...remaining);

  for (const msg of toDeliver) {
    const syncMsg = { ...msg.data.sync };
    if (msg.data.workspaceId) syncMsg.workspaceId = msg.data.workspaceId;
    await to.sync.handleMessage(from.peerId, syncMsg);
  }
}

// === Join Flow Tests ===

describe('SyncProtocol - Join Flow', () => {
  let alice: ReturnType<typeof createPeer>;
  let bob: ReturnType<typeof createPeer>;

  beforeEach(() => {
    alice = createPeer('alice');
    bob = createPeer('bob');
  });

  test('complete join flow: request → accept → workspace synced', async () => {
    // Alice creates workspace
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');

    // Bob sends join request
    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });

    // Deliver Bob's request to Alice
    await deliver(bob, alice);

    // Alice should have processed it and sent acceptance
    expect(alice.events).toHaveLength(1);
    expect(alice.events[0].type).toBe('member-joined');

    // Alice's workspace should now have Bob
    expect(alice.wm.getWorkspace(ws.id)!.members).toHaveLength(2);

    // Deliver Alice's acceptance to Bob
    await deliver(alice, bob);

    // Bob should have processed the join payload.
    expect(bob.events.some((event) => event.type === 'workspace-joined')).toBe(true);

    const bobWS = bob.wm.getWorkspace(ws.id);
    expect(bobWS).toBeDefined();
    expect(bobWS!.name).toBe('Team');
    expect(bobWS!.members).toHaveLength(2);
    expect(bobWS!.channels).toHaveLength(1);
    expect(bobWS!.channels[0].name).toBe('general');
  });

  test('join-accepted includes all existing channels for the new member', async () => {
    const ws = alice.wm.createWorkspace('Engineering', 'alice', 'Alice', 'alice-key');
    const backend = alice.wm.createChannel(ws.id, 'backend', 'alice');
    const frontend = alice.wm.createChannel(ws.id, 'frontend', 'alice');

    expect(backend.success).toBe(true);
    expect(frontend.success).toBe(true);

    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });

    await deliver(bob, alice);
    await deliver(alice, bob);

    const bobWS = bob.wm.getWorkspace(ws.id);
    expect(bobWS).toBeDefined();
    const channelNames = (bobWS?.channels ?? []).map((channel) => channel.name).sort();
    expect(channelNames).toEqual(['backend', 'frontend', 'general']);
  });

  test('join-accepted sends DEP-007 compact snapshot and omits full message history payload', async () => {
    const ws = alice.wm.createWorkspace('Snapshot Team', 'alice', 'Alice', 'alice-key');
    const channelId = ws.channels[0].id;
    const seeded = await alice.ms.createMessage(channelId, 'alice', 'seed message');
    const addResult = await alice.ms.addMessage(seeded);
    expect(addResult.success).toBe(true);

    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });

    await deliver(bob, alice);

    const joinAccepted = alice.outbox.find((packet) => packet.to === 'bob' && packet.data.sync?.type === 'join-accepted')?.data.sync;
    expect(joinAccepted).toBeDefined();
    expect(joinAccepted.snapshot).toBeDefined();
    expect(joinAccepted.snapshot.type).toBe('workspace-snapshot');
    expect(joinAccepted.snapshot.workspaceId).toBe(ws.id);
    expect(joinAccepted.snapshot.snapshotVersion).toBe(1);
    expect(joinAccepted.snapshot.channels).toHaveLength(1);
    expect(joinAccepted.snapshot.channels[0].id).toBe(channelId);
    expect(joinAccepted.snapshot.channels[0].messageCount).toBe(1);
    expect(joinAccepted.snapshot.channels[0].headHash).toMatch(/^[a-f0-9]{64}$/);
    expect(joinAccepted.snapshot.channels[0].negentropyFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(joinAccepted.snapshot.channels[0].lastMessageAt).toBeGreaterThan(0);
    expect(joinAccepted.messageHistory ?? {}).toEqual({});
  });

  test('join with invalid invite code is rejected', async () => {
    alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');

    bob.sync.requestJoin('alice', 'WRONGCODE', {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });

    await deliver(bob, alice);
    await deliver(alice, bob);

    // Bob should get rejection
    expect(bob.events).toHaveLength(1);
    expect(bob.events[0].type).toBe('join-rejected');
    expect((bob.events[0] as any).reason).toContain('Invalid invite code');
  });

  test('join with revoked invite id is rejected', async () => {
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');
    alice.wm.updatePermissions(ws.id, 'alice', { revokedInviteIds: ['inv-revoked-1'] });

    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    }, 'inv-revoked-1');

    await deliver(bob, alice);
    await deliver(alice, bob);

    expect(bob.events).toHaveLength(1);
    expect(bob.events[0].type).toBe('join-rejected');
    expect((bob.events[0] as any).reason).toContain('revoked');

    const aliceWs = alice.wm.getWorkspace(ws.id)!;
    expect(aliceWs.members.some((m) => m.peerId === 'bob')).toBe(false);
  });

  test('host-side maxUses: a second join beyond maxUses=1 is rejected authoritatively', async () => {
    const carol = createPeer('carol');
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');

    // First joiner (Bob) consumes the single use of the invite.
    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    }, 'inv-single-use', { maxUses: 1 });

    await deliver(bob, alice);
    await deliver(alice, bob);

    expect(bob.events.some((event) => event.type === 'workspace-joined')).toBe(true);
    expect(alice.wm.getWorkspace(ws.id)!.members.some((m) => m.peerId === 'bob')).toBe(true);

    // Second joiner (Carol) presents the SAME inviteId — the host (Alice) must
    // reject it even though Carol's localStorage knows nothing about prior uses.
    carol.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'carol', alias: 'Carol', publicKey: 'carol-key',
      joinedAt: Date.now(), role: 'member',
    }, 'inv-single-use', { maxUses: 1 });

    await deliver(carol, alice);
    await deliver(alice, carol);

    expect(carol.events).toHaveLength(1);
    expect(carol.events[0].type).toBe('join-rejected');
    expect((carol.events[0] as any).reason).toContain('maximum uses');

    // Authoritative: Carol must NOT have been added to Alice's workspace.
    const aliceWs = alice.wm.getWorkspace(ws.id)!;
    expect(aliceWs.members.some((m) => m.peerId === 'carol')).toBe(false);
    expect(aliceWs.members).toHaveLength(2); // alice + bob only
  });

  test('host-side maxUses: an already-joined member re-joining does not consume a use', async () => {
    const carol = createPeer('carol');
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');

    const join = (peer: ReturnType<typeof createPeer>, key: string) => {
      peer.sync.requestJoin('alice', ws.inviteCode, {
        peerId: peer.peerId, alias: peer.peerId, publicKey: key,
        joinedAt: Date.now(), role: 'member',
      }, 'inv-two-use', { maxUses: 2 });
    };

    // Bob joins (use 1).
    join(bob, 'bob-key');
    await deliver(bob, alice);
    await deliver(alice, bob);

    // Bob re-sends the same join request — must NOT burn the remaining use.
    join(bob, 'bob-key');
    await deliver(bob, alice);
    await deliver(alice, bob);

    // Carol should still be able to claim the second use.
    join(carol, 'carol-key');
    await deliver(carol, alice);
    await deliver(alice, carol);

    expect(carol.events.some((event) => event.type === 'workspace-joined')).toBe(true);
    const aliceWs = alice.wm.getWorkspace(ws.id)!;
    expect(aliceWs.members.some((m) => m.peerId === 'carol')).toBe(true);
  });

  test('join syncs message history', async () => {
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');
    const channelId = ws.channels[0].id;

    // Alice sends some messages
    for (let i = 0; i < 3; i++) {
      const msg = await alice.ms.createMessage(channelId, 'alice', `Message ${i}`);
      msg.timestamp = 1000 + i * 100;
      await alice.ms.addMessage(msg);
    }

    // Bob joins
    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });

    await deliver(bob, alice);
    await deliver(alice, bob);

    // Bob should request a bootstrap history page when join-accepted omits full history.
    expect(
      bob.outbox.some((packet) => packet.to === 'alice' && packet.data.sync?.type === 'history-page-request'),
    ).toBe(true);

    await deliver(bob, alice);
    await deliver(alice, bob);

    // Bob should have the messages after history bootstrap.
    const bobMessages = bob.ms.getMessages(channelId);
    expect(bobMessages).toHaveLength(3);
    // Sync history intentionally omits plaintext content.
    expect(bobMessages[0].content).toBe('');
    expect(bobMessages[2].content).toBe('');
    expect(bobMessages[0].senderId).toBe('alice');
    expect(bobMessages[2].prevHash).toBeDefined();
  });

  test('duplicate join is rejected', async () => {
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');

    // Bob joins first time
    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });
    await deliver(bob, alice);
    await deliver(alice, bob);

    // Bob tries to join again
    bob.outbox.length = 0;
    bob.events.length = 0;

    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });
    await deliver(bob, alice);
    await deliver(alice, bob);

    expect(bob.events).toHaveLength(1);
    expect(bob.events[0].type).toBe('join-rejected');
  });
});

// === Broadcasting Tests ===

describe('SyncProtocol - Broadcasting', () => {
  let alice: ReturnType<typeof createPeer>;
  let bob: ReturnType<typeof createPeer>;
  let charlie: ReturnType<typeof createPeer>;

  beforeEach(() => {
    alice = createPeer('alice');
    bob = createPeer('bob');
    charlie = createPeer('charlie');

    // Set up workspace with all three members
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');
    alice.wm.addMember(ws.id, { peerId: 'bob', alias: 'Bob', publicKey: 'bob-key', joinedAt: Date.now(), role: 'member' });
    alice.wm.addMember(ws.id, { peerId: 'charlie', alias: 'Charlie', publicKey: 'charlie-key', joinedAt: Date.now(), role: 'member' });

    // Clone workspace to Bob and Charlie
    bob.wm.importWorkspace(JSON.parse(JSON.stringify(alice.wm.exportWorkspace(ws.id)!)));
    charlie.wm.importWorkspace(JSON.parse(JSON.stringify(alice.wm.exportWorkspace(ws.id)!)));
  });

  test('broadcasts member joined to all peers', async () => {
    const ws = alice.wm.getAllWorkspaces()[0];
    const newMember = { peerId: 'dave', alias: 'Dave', publicKey: 'dave-key', joinedAt: Date.now(), role: 'member' as const };

    alice.sync.broadcastMemberJoined(ws.id, newMember, ['bob', 'charlie']);

    expect(alice.outbox).toHaveLength(2);
    expect(alice.outbox[0].to).toBe('bob');
    expect(alice.outbox[1].to).toBe('charlie');

    // Deliver to Bob
    await deliver(alice, bob);
    expect(bob.events).toHaveLength(1);
    expect(bob.events[0].type).toBe('member-joined');
  });

  test('broadcasts channel creation', async () => {
    const ws = alice.wm.getAllWorkspaces()[0];
    const result = alice.wm.createChannel(ws.id, 'random', 'alice');

    alice.sync.broadcastChannelCreated(ws.id, result.channel!, ['bob', 'charlie']);

    // Deliver to both
    await deliver(alice, bob);
    await deliver(alice, charlie);

    expect(bob.events.some(e => e.type === 'channel-created')).toBe(true);
    expect(charlie.events.some(e => e.type === 'channel-created')).toBe(true);
  });

  test('broadcasts message to workspace peers', async () => {
    const ws = alice.wm.getAllWorkspaces()[0];
    const channelId = ws.channels[0].id;

    const msg = await alice.ms.createMessage(channelId, 'alice', 'Hello everyone!');
    msg.timestamp = 5000;
    await alice.ms.addMessage(msg);

    alice.sync.broadcastMessage(ws.id, channelId, msg, ['bob', 'charlie']);

    expect(alice.outbox).toHaveLength(2);

    // Deliver to Bob
    await deliver(alice, bob);

    // Wait for async addMessage
    await new Promise(r => setTimeout(r, 10));

    expect(bob.events.some(e => e.type === 'message-received')).toBe(true);
    const bobMsgs = bob.ms.getMessages(channelId);
    expect(bobMsgs).toHaveLength(1);
    expect(bobMsgs[0].content).toBe('Hello everyone!');
  });

  test('drops channel messages that target a workspace the receiver has not joined', async () => {
    const wsAlpha = alice.wm.createWorkspace('WS-Alpha', 'alice', 'Alice', 'alice-key');
    const wsBeta = alice.wm.createWorkspace('WS-Beta', 'alice', 'Alice', 'alice-key');

    // Bob is only a member of WS-Alpha
    alice.wm.addMember(wsAlpha.id, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key', joinedAt: Date.now(), role: 'member',
    });
    bob.wm.importWorkspace(JSON.parse(JSON.stringify(alice.wm.exportWorkspace(wsAlpha.id)!)));

    const betaChannel = wsBeta.channels[0].id;
    const msg = await alice.ms.createMessage(betaChannel, 'alice', 'Secret beta message');
    msg.timestamp = 9000;
    await alice.ms.addMessage(msg);

    // Simulate an accidental fanout to Bob. Receiver must still reject by workspace boundaries.
    alice.sync.broadcastMessage(wsBeta.id, betaChannel, msg, ['bob']);
    await deliver(alice, bob);

    expect(bob.events.some((event) => event.type === 'message-received')).toBe(false);
    expect(bob.ms.getMessages(betaChannel)).toHaveLength(0);
  });

  test('does not broadcast to self', async () => {
    const ws = alice.wm.getAllWorkspaces()[0];
    const newMember = { peerId: 'dave', alias: 'Dave', publicKey: 'dave-key', joinedAt: Date.now(), role: 'member' as const };

    alice.sync.broadcastMemberJoined(ws.id, newMember, ['alice', 'bob']);

    // Should only send to bob, not to self
    expect(alice.outbox).toHaveLength(1);
    expect(alice.outbox[0].to).toBe('bob');
  });
});

// === Sync Request/Response Tests ===

describe('SyncProtocol - Full Sync', () => {
  test('peer requests and receives full workspace sync', async () => {
    const alice = createPeer('alice');
    const bob = createPeer('bob');

    // Alice has workspace with messages
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');
    alice.wm.addMember(ws.id, { peerId: 'bob', alias: 'Bob', publicKey: 'bob-key', joinedAt: Date.now(), role: 'member' });
    alice.wm.createChannel(ws.id, 'dev', 'alice');

    const channels = alice.wm.getChannels(ws.id);
    for (const ch of channels) {
      for (let i = 0; i < 2; i++) {
        const msg = await alice.ms.createMessage(ch.id, 'alice', `${ch.name} msg ${i}`);
        msg.timestamp = 1000 + i * 100;
        await alice.ms.addMessage(msg);
      }
    }

    // Bob requests sync
    bob.sync.requestSync('alice', ws.id);
    await deliver(bob, alice);
    await deliver(alice, bob);

    // Bob should have everything
    expect(bob.events.some(e => e.type === 'sync-complete')).toBe(true);

    const bobWS = bob.wm.getWorkspace(ws.id)!;
    expect(bobWS.name).toBe('Team');
    expect(bobWS.channels).toHaveLength(2); // general + dev

    for (const ch of bobWS.channels) {
      const msgs = bob.ms.getMessages(ch.id);
      expect(msgs).toHaveLength(2);
    }
  });

  test('ignores sync-request from non-members', async () => {
    const alice = createPeer('alice');
    const bob = createPeer('bob');

    const ws = alice.wm.createWorkspace('Private', 'alice', 'Alice', 'alice-key');
    // Bob is not added to workspace membership.

    bob.sync.requestSync('alice', ws.id);
    await deliver(bob, alice);

    // Alice should not respond with sync-response to unauthorized requester.
    expect(alice.outbox.some((entry) => entry.to === 'bob')).toBe(false);
  });

  test('sync imports metadata-only history even if original plaintext was tampered', async () => {
    const alice = createPeer('alice');
    const bob = createPeer('bob');

    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');
    alice.wm.addMember(ws.id, { peerId: 'bob', alias: 'Bob', publicKey: 'bob-key', joinedAt: Date.now(), role: 'member' });
    const channelId = ws.channels[0].id;

    // Build legitimate chain
    for (let i = 0; i < 3; i++) {
      const msg = await alice.ms.createMessage(channelId, 'alice', `Msg ${i}`);
      msg.timestamp = 1000 + i * 100;
      await alice.ms.addMessage(msg);
    }

    // Tamper with Alice's messages before sync
    const msgs = alice.ms.getMessages(channelId);
    msgs[1].content = 'TAMPERED BY ALICE';

    // Bob requests sync
    bob.sync.requestSync('alice', ws.id);
    await deliver(bob, alice);
    await deliver(alice, bob);

    // Metadata-only sync does not include plaintext content, so it cannot validate content tampering.
    const bobMsgs = bob.ms.getMessages(channelId);
    expect(bobMsgs).toHaveLength(3);
    expect(bobMsgs.every((m) => m.content === '')).toBe(true);
  });
});

// === Three-Peer Scenarios ===

describe('SyncProtocol - Three Peers', () => {
  test('new member joins and gets full state from any existing member', async () => {
    const alice = createPeer('alice');
    const bob = createPeer('bob');
    const charlie = createPeer('charlie');

    // Alice creates workspace, Bob joins via Alice
    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'key');

    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob', alias: 'Bob', publicKey: 'bob-key',
      joinedAt: Date.now(), role: 'member',
    });
    await deliver(bob, alice);
    await deliver(alice, bob);

    // Alice adds messages
    const channelId = ws.channels[0].id;
    const msg = await alice.ms.createMessage(channelId, 'alice', 'Hello team');
    msg.timestamp = 5000;
    await alice.ms.addMessage(msg);

    // Now Charlie joins via Bob (not Alice!)
    // But Bob needs the message first
    bob.sync.requestSync('alice', ws.id);
    await deliver(bob, alice);
    await deliver(alice, bob);

    // Charlie joins via Bob
    charlie.sync.requestJoin('bob', ws.inviteCode, {
      peerId: 'charlie', alias: 'Charlie', publicKey: 'charlie-key',
      joinedAt: Date.now(), role: 'member',
    });
    await deliver(charlie, bob);
    await deliver(bob, charlie);
    await deliver(charlie, bob);
    await deliver(bob, charlie);

    // Charlie should have workspace + messages
    const charlieWS = charlie.wm.getWorkspace(ws.id);
    expect(charlieWS).toBeDefined();
    expect(charlieWS!.members.length).toBeGreaterThanOrEqual(2);

    const charlieMsgs = charlie.ms.getMessages(channelId);
    expect(charlieMsgs).toHaveLength(1);
    expect(charlieMsgs[0].content).toBe('');
  });
});
