import { beforeEach, describe, expect, test } from 'bun:test';
import { MessageStore } from '../../src/messages/MessageStore';
import { DirectoryProtocol } from '../../src/workspace/DirectoryProtocol';
import { DirectoryShardPlanner } from '../../src/workspace/DirectoryShardPlanner';
import { SyncProtocol } from '../../src/workspace/SyncProtocol';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager';

const member = (peerId: string, alias = peerId) => ({
  peerId,
  alias,
  publicKey: `${peerId}-pk`,
  joinedAt: 1,
  role: 'member' as const,
});

function createPeer(peerId: string) {
  const wm = new WorkspaceManager();
  const ms = new MessageStore();
  const events: any[] = [];
  const outbox: { to: string; data: any }[] = [];
  const sendFn = (targetPeerId: string, data: any) => {
    outbox.push({ to: targetPeerId, data });
    return true;
  };
  const sync = new SyncProtocol(wm, ms, sendFn, (event) => events.push(event), peerId);
  return { wm, ms, events, outbox, sync };
}

describe('DirectoryShardPlanner', () => {
  test('deterministically partitions members into shard prefixes', () => {
    const plannerA = new DirectoryShardPlanner();
    const plannerB = new DirectoryShardPlanner();

    const a1 = plannerA.getShardPrefixForMember(member('alice'));
    const a2 = plannerA.getShardPrefixForMember(member('bob'));
    const b1 = plannerB.getShardPrefixForMember(member('alice'));
    const b2 = plannerB.getShardPrefixForMember(member('bob'));

    expect(a1).toBe(b1);
    expect(a2).toBe(b2);
    expect(a1).toHaveLength(2);
    expect(a2).toHaveLength(2);
  });

  test('builds shard refs with replica advertisements', () => {
    const planner = new DirectoryShardPlanner();
    const refs = planner.planShardRefs(
      'ws-1',
      [member('alice'), member('bob'), member('charlie')],
      ['peer-2', 'peer-1', 'peer-1'],
    );

    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref.workspaceId).toBe('ws-1');
      expect(ref.shardId).toContain(ref.shardPrefix);
      expect(ref.replicaPeerIds).toEqual([...new Set(ref.replicaPeerIds)].sort());
    }
  });
});

describe('DirectoryProtocol', () => {
  let wm: WorkspaceManager;
  let protocol: DirectoryProtocol;
  let workspaceId: string;

  beforeEach(() => {
    wm = new WorkspaceManager();
    const ws = wm.createWorkspace('Big Team', 'owner', 'Owner', 'owner-pk');
    workspaceId = ws.id;

    ['alice', 'bob', 'charlie', 'diana', 'eve'].forEach((peerId, idx) => {
      wm.addMember(workspaceId, {
        peerId,
        alias: peerId.toUpperCase(),
        publicKey: `${peerId}-pk`,
        joinedAt: idx + 2,
        role: 'member',
      });
    });

    protocol = new DirectoryProtocol(wm, new DirectoryShardPlanner());
  });

  test('returns member directory pages by cursor', () => {
    const first = protocol.getMemberPage(workspaceId, { pageSize: 3 });
    expect(first.members).toHaveLength(3);
    expect(first.nextCursor).toBeDefined();

    const second = protocol.getMemberPage(workspaceId, { pageSize: 3, cursor: first.nextCursor });
    expect(second.members.length).toBeGreaterThan(0);

    const firstIds = new Set(first.members.map((m) => m.peerId));
    const secondIds = new Set(second.members.map((m) => m.peerId));
    expect([...firstIds].some((id) => secondIds.has(id))).toBe(false);
  });

  test('does not wrap back to the first page after the terminal cursor', () => {
    const page = protocol.getMemberPage(workspaceId, { pageSize: 50 });
    expect(page.nextCursor).toBeUndefined();

    const last = page.members[page.members.length - 1]!;
    const beyondEnd = protocol.getMemberPage(workspaceId, {
      pageSize: 50,
      cursor: `${last.identityId || last.peerId}`,
    });

    expect(beyondEnd.members).toHaveLength(0);
    expect(beyondEnd.nextCursor).toBeUndefined();
  });

  test('caps requested page size aggressively', () => {
    const page = protocol.getMemberPage(workspaceId, { pageSize: 9999 });
    expect(page.pageSize).toBe(200);
  });

  test('includes allowWorkspaceDMs in member summaries', () => {
    wm.addMember(workspaceId, {
      peerId: 'frank',
      alias: 'Frank',
      publicKey: 'frank-pk',
      joinedAt: 20,
      role: 'member',
      allowWorkspaceDMs: false,
    });

    const page = protocol.getMemberPage(workspaceId, { pageSize: 200 });
    expect(page.members.find((member) => member.peerId === 'frank')?.allowWorkspaceDMs).toBe(false);
  });

  test('supports shard-scoped page requests', () => {
    const all = protocol.getMemberPage(workspaceId, { pageSize: 200 });
    const target = all.members[0];
    const shardPrefix = protocol.getShardPrefixForMember(target.peerId, workspaceId)!;

    const shardPage = protocol.getMemberPage(workspaceId, { pageSize: 200, shardPrefix });
    expect(shardPage.members.length).toBeGreaterThan(0);
    for (const item of shardPage.members) {
      expect(protocol.getShardPrefixForMember(item.peerId, workspaceId)).toBe(shardPrefix);
    }
  });

  test('builds member-page response and repair request messages', () => {
    const response = protocol.buildMemberPageResponse(workspaceId, { pageSize: 2 });
    expect(response.type).toBe('member-page-response');
    expect(response.page.members).toHaveLength(2);

    const repair = protocol.buildShardRepairRequest(workspaceId, 'aa', 'peer-1', ['peer-2']);
    expect(repair.type).toBe('directory-shard-repair');
    expect(repair.shardId).toBe('aa');
    expect(repair.requestedBy).toBe('peer-1');
  });

  test('enforces medium-workspace shard replica minimum 2 and preferred 3 when available', () => {
    const mediumMembers = Array.from({ length: 140 }, (_, idx) => member(`member-${idx + 1}`));

    const advertisements = protocol.buildShardAdvertisement(
      workspaceId,
      mediumMembers,
      ['replica-4', 'replica-2', 'replica-1', 'replica-3', 'replica-2'],
    );

    expect(advertisements.length).toBeGreaterThan(0);
    for (const entry of advertisements) {
      expect(entry.shard.replicaPeerIds).toEqual(['replica-1', 'replica-2', 'replica-3']);
    }
  });

  test('keeps two replicas for medium-workspace shards when exactly two are available', () => {
    const mediumMembers = Array.from({ length: 140 }, (_, idx) => member(`member-${idx + 1}`));

    const advertisements = protocol.buildShardAdvertisement(
      workspaceId,
      mediumMembers,
      ['replica-b', 'replica-a'],
    );

    expect(advertisements.length).toBeGreaterThan(0);
    for (const entry of advertisements) {
      expect(entry.shard.replicaPeerIds).toEqual(['replica-a', 'replica-b']);
    }
  });

  test('returns exactly 50 members with nextCursor for workspaces over 50 members', () => {
    for (let idx = 1; idx <= 75; idx += 1) {
      const suffix = String(idx).padStart(3, '0');
      const peerId = `member-${suffix}`;
      wm.addMember(workspaceId, {
        peerId,
        alias: `Member ${suffix}`,
        publicKey: `${peerId}-pk`,
        joinedAt: idx + 20,
        role: 'member',
      });
    }

    const expectedTotal = wm.getWorkspace(workspaceId)?.members.length;
    const page = protocol.getMemberPage(workspaceId, { pageSize: 50 });
    expect(page.members).toHaveLength(50);
    expect(page.nextCursor).toBeDefined();
    expect(page.total).toBe(expectedTotal);
  });

  test('sequential page requests cover all members without duplication', () => {
    for (let idx = 1; idx <= 75; idx += 1) {
      const suffix = String(idx).padStart(3, '0');
      const peerId = `member-${suffix}`;
      wm.addMember(workspaceId, {
        peerId,
        alias: `Member ${suffix}`,
        publicKey: `${peerId}-pk`,
        joinedAt: idx + 20,
        role: 'member',
      });
    }

    const seenPeerIds = new Set<string>();
    const expectedTotal = wm.getWorkspace(workspaceId)?.members.length;
    let cursor: string | undefined;
    let pageCount = 0;

    do {
      const page = protocol.getMemberPage(workspaceId, { pageSize: 50, cursor });
      pageCount += 1;
      expect(page.total).toBe(expectedTotal);
      for (const item of page.members) {
        expect(seenPeerIds.has(item.peerId)).toBe(false);
        seenPeerIds.add(item.peerId);
      }
      cursor = page.nextCursor;
    } while (cursor);

    expect(pageCount).toBe(2);
    expect(seenPeerIds.size).toBe(expectedTotal);
  });
});

describe('SyncProtocol directory messages', () => {
  test('requests and serves member directory pages at runtime', async () => {
    const alice = createPeer('alice');
    const ws = alice.wm.createWorkspace('Huge Team', 'alice', 'Alice', 'alice-key');
    alice.wm.addMember(ws.id, { peerId: 'bob', alias: 'Bob', publicKey: 'bob-key', joinedAt: 2, role: 'member' });
    alice.wm.addMember(ws.id, { peerId: 'charlie', alias: 'Charlie', publicKey: 'charlie-key', joinedAt: 3, role: 'member' });

    alice.sync.requestMemberPage('bob', ws.id, { pageSize: 2 });
    expect(alice.outbox[0]?.data.sync.type).toBe('member-page-request');

    await alice.sync.handleMessage('bob', alice.outbox[0].data.sync);
    expect(alice.outbox[1]?.to).toBe('bob');
    expect(alice.outbox[1]?.data.sync.type).toBe('member-page-response');
    expect(alice.outbox[1]?.data.sync.page.members).toHaveLength(2);
  });

  test('emits member-page-received when a page response arrives', async () => {
    const bob = createPeer('bob');

    await bob.sync.handleMessage('alice', {
      type: 'member-page-response',
      page: {
        workspaceId: 'ws-1',
        pageSize: 2,
        members: [
          { peerId: 'alice', alias: 'Alice', role: 'owner', joinedAt: 1 },
          { peerId: 'bob', alias: 'Bob', role: 'member', joinedAt: 2 },
        ],
        nextCursor: 'bob',
      },
    });

    expect(bob.events).toContainEqual({
      type: 'member-page-received',
      workspaceId: 'ws-1',
      page: {
        workspaceId: 'ws-1',
        pageSize: 2,
        members: [
          { peerId: 'alice', alias: 'Alice', role: 'owner', joinedAt: 1 },
          { peerId: 'bob', alias: 'Bob', role: 'member', joinedAt: 2 },
        ],
        nextCursor: 'bob',
      },
    });
  });

  test('merges advertised directory shards into workspace state and answers repair requests', async () => {
    const alice = createPeer('alice');
    const ws = alice.wm.createWorkspace('Huge Team', 'alice', 'Alice', 'alice-key');
    alice.wm.addMember(ws.id, { peerId: 'bob', alias: 'Bob', publicKey: 'bob-key', joinedAt: 2, role: 'member' });
    ws.directoryShards = [{
      workspaceId: ws.id,
      shardId: `${ws.id}:aa`,
      shardPrefix: 'aa',
      replicaPeerIds: ['alice'],
      version: 1,
    }];

    await alice.sync.handleMessage('bob', {
      type: 'directory-shard-advertisement',
      shard: {
        workspaceId: ws.id,
        shardId: `${ws.id}:aa`,
        shardPrefix: 'aa',
        replicaPeerIds: ['alice', 'bob', 'bob'],
        version: 2,
      },
    });

    expect(alice.wm.getWorkspace(ws.id)?.directoryShards).toEqual([
      {
        workspaceId: ws.id,
        shardId: `${ws.id}:aa`,
        shardPrefix: 'aa',
        replicaPeerIds: ['alice', 'bob'],
        version: 2,
      },
    ]);
    expect(alice.events[alice.events.length - 1]).toEqual({
      type: 'directory-shards-updated',
      workspaceId: ws.id,
      shards: [
        {
          workspaceId: ws.id,
          shardId: `${ws.id}:aa`,
          shardPrefix: 'aa',
          replicaPeerIds: ['alice', 'bob'],
          version: 2,
        },
      ],
    });

    await alice.sync.handleMessage('bob', {
      type: 'directory-shard-repair',
      workspaceId: ws.id,
      shardId: `${ws.id}:aa`,
      requestedBy: 'bob',
      targetReplicaPeerIds: ['alice'],
    });

    expect(alice.outbox[alice.outbox.length - 1]).toEqual({
      to: 'bob',
      data: {
        type: 'workspace-sync',
        workspaceId: ws.id,
        sync: {
          type: 'directory-shard-advertisement',
          shard: {
            workspaceId: ws.id,
            shardId: `${ws.id}:aa`,
            shardPrefix: 'aa',
            replicaPeerIds: ['alice', 'bob'],
            version: 2,
          },
        },
      },
    });
  });
});
