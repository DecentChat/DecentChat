import { beforeEach, describe, expect, test } from 'bun:test';
import { MessageStore } from '../../src/messages/MessageStore';
import { SyncProtocol, type SyncEvent } from '../../src/workspace/SyncProtocol';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager';

function createPeer(peerId: string) {
  const wm = new WorkspaceManager();
  const ms = new MessageStore();
  const events: SyncEvent[] = [];
  const outbox: Array<{ to: string; data: any }> = [];

  const sync = new SyncProtocol(
    wm,
    ms,
    (targetPeerId: string, data: any) => {
      outbox.push({ to: targetPeerId, data });
      return true;
    },
    (event) => events.push(event),
    peerId,
  );

  return { peerId, wm, ms, sync, events, outbox };
}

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

function seedLargeWorkspaceMembership(alice: ReturnType<typeof createPeer>, workspaceId: string, count: number): void {
  for (let i = 0; i < count; i++) {
    const peerId = 'member-' + i;
    alice.wm.addMember(workspaceId, {
      peerId,
      alias: 'Member ' + i,
      publicKey: 'member-key-' + i,
      joinedAt: Date.now() + i,
      role: 'member',
    });
  }
}

describe('SyncProtocol shell join behavior', () => {
  let alice: ReturnType<typeof createPeer>;
  let bob: ReturnType<typeof createPeer>;

  beforeEach(() => {
    alice = createPeer('alice');
    bob = createPeer('bob');
  });

  test('sends workspace shell for capable joiner when member count exceeds threshold', async () => {
    const ws = alice.wm.createWorkspace('Large Team', 'alice', 'Alice', 'alice-key');
    seedLargeWorkspaceMembership(alice, ws.id, 101);

    bob.sync.requestJoin(
      'alice',
      ws.inviteCode,
      {
        peerId: 'bob',
        alias: 'Bob',
        publicKey: 'bob-key',
        joinedAt: Date.now(),
        role: 'member',
      },
      undefined,
      { peerCapabilities: { shellJoin: true } },
    );

    await deliver(bob, alice);

    const joinAccepted = alice.outbox.find((packet) => packet.to === 'bob' && packet.data.sync?.type === 'join-accepted')?.data.sync;
    expect(joinAccepted).toBeDefined();
    expect(joinAccepted.workspace).toBeUndefined();
    expect(joinAccepted.shell).toBeDefined();
    expect(joinAccepted.shell.memberCount).toBeGreaterThan(100);

    await deliver(alice, bob);

    const joined = bob.events.find((event) => event.type === 'workspace-joined');
    expect(joined).toBeDefined();
    if (!joined || joined.type !== 'workspace-joined') {
      throw new Error('Expected workspace-joined event');
    }
    expect(joined.workspace.members).toHaveLength(0);
    expect(joined.workspace.shell?.memberCount).toBeGreaterThan(100);
  });

  test('keeps full workspace payload for legacy joiners even above threshold', async () => {
    const ws = alice.wm.createWorkspace('Large Team', 'alice', 'Alice', 'alice-key');
    seedLargeWorkspaceMembership(alice, ws.id, 101);

    bob.sync.requestJoin('alice', ws.inviteCode, {
      peerId: 'bob',
      alias: 'Bob',
      publicKey: 'bob-key',
      joinedAt: Date.now(),
      role: 'member',
    });

    await deliver(bob, alice);

    const joinAccepted = alice.outbox.find((packet) => packet.to === 'bob' && packet.data.sync?.type === 'join-accepted')?.data.sync;
    expect(joinAccepted).toBeDefined();
    expect(joinAccepted.workspace).toBeDefined();
    expect(joinAccepted.shell).toBeUndefined();
    expect(joinAccepted.workspace.members.length).toBeGreaterThan(100);
  });
});
