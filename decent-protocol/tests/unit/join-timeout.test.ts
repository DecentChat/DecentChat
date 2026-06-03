/**
 * SyncProtocol join drop/timeout resilience (JOIN-PROTO-NO-TIMEOUT)
 *
 * requestJoin() used to be fire-and-forget: a dropped join-accepted hung the
 * joiner forever. These tests lock in the fix:
 *   1. A dropped join-accepted triggers bounded resends + a `join-timeout`
 *      SyncEvent once all attempts are exhausted.
 *   2. A join-accepted (or join-rejected) clears the pending request so the
 *      timeout never fires and no spurious resends are sent.
 *
 * Uses a deterministic fake-timer harness so no wall-clock waiting is needed.
 */

import { describe, test, expect, beforeEach, afterEach, setSystemTime } from 'bun:test';
import { SyncProtocol, SyncEvent } from '../../src/workspace/SyncProtocol';
import { WorkspaceManager } from '../../src/workspace/WorkspaceManager';
import { MessageStore } from '../../src/messages/MessageStore';

type SentMsg = { to: string; data: any };

/**
 * Deterministic virtual-time harness. We capture setTimeout calls and fire them
 * in due order when advance() is called, so nested resends are exercised
 * predictably without real delays.
 */
function withFakeTimers() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;

  let nextId = 1;
  const timers = new Map<number, { fn: (...args: any[]) => void; due: number }>();
  let now = 0;

  (globalThis as any).setTimeout = ((fn: (...args: any[]) => void, delay = 0) => {
    const id = nextId++;
    timers.set(id, { fn, due: now + delay });
    return { unref() { return this; }, ref() { return this; }, _id: id } as any;
  }) as typeof setTimeout;

  (globalThis as any).clearTimeout = ((handle: any) => {
    const id = typeof handle === 'object' && handle ? handle._id : handle;
    timers.delete(id as number);
  }) as typeof clearTimeout;

  return {
    advance(ms: number) {
      now += ms;
      let ran = true;
      while (ran) {
        ran = false;
        for (const [id, t] of [...timers.entries()].sort((a, b) => a[1].due - b[1].due)) {
          if (t.due <= now) {
            timers.delete(id);
            t.fn();
            ran = true;
            break;
          }
        }
      }
    },
    pending() {
      return timers.size;
    },
    restore() {
      (globalThis as any).setTimeout = realSetTimeout;
      (globalThis as any).clearTimeout = realClearTimeout;
    },
  };
}

function createPeer(peerId: string) {
  const wm = new WorkspaceManager();
  const ms = new MessageStore();
  const events: SyncEvent[] = [];
  const sent: SentMsg[] = [];

  const sendFn = (targetPeerId: string, data: any) => {
    sent.push({ to: targetPeerId, data });
    return true;
  };
  const onEvent = (event: SyncEvent) => {
    events.push(event);
  };

  const sync = new SyncProtocol(wm, ms, sendFn, onEvent, peerId);
  return { peerId, wm, ms, sync, events, sent };
}

const member = (peerId: string) => ({
  peerId,
  alias: peerId,
  publicKey: `${peerId}-key`,
  joinedAt: 0,
  role: 'member' as const,
});

describe('SyncProtocol join drop/timeout (JOIN-PROTO-NO-TIMEOUT)', () => {
  let clock: ReturnType<typeof withFakeTimers>;

  beforeEach(() => {
    setSystemTime(new Date(0));
    clock = withFakeTimers();
  });

  afterEach(() => {
    clock.restore();
    setSystemTime();
  });

  test('dropped join-accepted: bounded resends then a join-timeout event', () => {
    const bob = createPeer('bob');

    bob.sync.requestJoin('alice', 'invite-1', member('bob'), 'invite-id-1');

    const joinRequests = () => bob.sent.filter((m) => m.data?.sync?.type === 'join-request');
    // Initial send is immediate.
    expect(joinRequests()).toHaveLength(1);
    expect(bob.events.filter((e) => e.type === 'join-timeout')).toHaveLength(0);

    // First resend at 5s.
    clock.advance(5_000);
    expect(joinRequests()).toHaveLength(2);

    // Second resend at +10s.
    clock.advance(10_000);
    expect(joinRequests()).toHaveLength(3);

    // No timeout yet — the next tick is the giveup.
    expect(bob.events.filter((e) => e.type === 'join-timeout')).toHaveLength(0);

    // Final tick: attempts exhausted -> join-timeout, no further resend.
    clock.advance(15_000);
    expect(joinRequests()).toHaveLength(3);

    const timeouts = bob.events.filter((e) => e.type === 'join-timeout');
    expect(timeouts).toHaveLength(1);
    expect((timeouts[0] as any).targetPeerId).toBe('alice');
    expect((timeouts[0] as any).inviteCode).toBe('invite-1');
    expect((timeouts[0] as any).attempts).toBe(3);

    // Everything is cleaned up — no dangling timers.
    expect(clock.pending()).toBe(0);
  });

  test('join-accepted clears the pending request: no timeout, no resends', async () => {
    const alice = createPeer('alice');
    const bob = createPeer('bob');

    const ws = alice.wm.createWorkspace('Team', 'alice', 'Alice', 'alice-key');

    bob.sync.requestJoin('alice', ws.inviteCode, member('bob'), 'invite-id-1');
    expect(bob.sent.filter((m) => m.data?.sync?.type === 'join-request')).toHaveLength(1);

    // Alice handles the request and emits an acceptance.
    const joinReq = bob.sent.find((m) => m.data?.sync?.type === 'join-request')!;
    await alice.sync.handleMessage('bob', joinReq.data.sync);
    const accept = alice.sent.find((m) => m.data?.sync?.type === 'join-accepted')!;
    expect(accept).toBeDefined();

    // Bob receives the accept BEFORE the first resend would fire.
    await bob.sync.handleMessage('alice', accept.data.sync);
    expect(bob.events.some((e) => e.type === 'workspace-joined')).toBe(true);

    // Advancing well past every resend/timeout window must not resend or time out.
    clock.advance(60_000);
    expect(bob.sent.filter((m) => m.data?.sync?.type === 'join-request')).toHaveLength(1);
    expect(bob.events.some((e) => e.type === 'join-timeout')).toBe(false);
    expect(clock.pending()).toBe(0);
  });

  test('join-rejected clears the pending request: no timeout fires afterwards', async () => {
    const bob = createPeer('bob');

    bob.sync.requestJoin('alice', 'bad-invite', member('bob'), 'invite-id-1');

    // A rejection arrives from the target peer.
    await bob.sync.handleMessage('alice', { type: 'join-rejected', reason: 'Invalid invite code' } as any);
    expect(bob.events.some((e) => e.type === 'join-rejected')).toBe(true);

    clock.advance(60_000);
    expect(bob.events.some((e) => e.type === 'join-timeout')).toBe(false);
    // Only the original request was sent; no resends after rejection.
    expect(bob.sent.filter((m) => m.data?.sync?.type === 'join-request')).toHaveLength(1);
    expect(clock.pending()).toBe(0);
  });

  test('cancelOutstandingJoins stops all resends/timeouts (teardown)', () => {
    const bob = createPeer('bob');
    bob.sync.requestJoin('alice', 'invite-x', member('bob'), 'invite-id-x');
    expect(clock.pending()).toBe(1);

    bob.sync.cancelOutstandingJoins();
    expect(clock.pending()).toBe(0);

    clock.advance(60_000);
    expect(bob.events.some((e) => e.type === 'join-timeout')).toBe(false);
    expect(bob.sent.filter((m) => m.data?.sync?.type === 'join-request')).toHaveLength(1);
  });
});
