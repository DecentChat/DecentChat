/**
 * mobile-join-maxuses.test.ts — INV-MAXUSES (mobile host-side enforcement)
 *
 * Drives the REAL MobileController.handleJoinRequest path (not a source-grep):
 * the mobile inviter (host) must authoritatively reject joins once a limited-use
 * invite's budget is exhausted, and a re-joining member must NOT consume a use.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { MobileController } from '../src/app/MobileController';
import * as appState from '../src/stores/appState';

type SentEntry = { peerId: string; payload: any };

class MockTransport {
  onConnect: ((peerId: string) => void) | null = null;
  onDisconnect: ((peerId: string) => void) | null = null;
  onMessage: ((peerId: string, payload: unknown) => void) | null = null;
  onError: ((error: Error) => void) | null = null;

  sent: SentEntry[] = [];

  async init(): Promise<string> {
    return 'me-peer';
  }

  async connect(): Promise<void> {
    return;
  }

  send(peerId: string, payload: any): boolean {
    this.sent.push({ peerId, payload });
    return true;
  }

  destroy(): void {
    return;
  }

  getMyPeerId(): string {
    return 'me-peer';
  }
}

function resetStores(): void {
  appState.workspaces.set([]);
  appState.activeWorkspaceId.set(null);
  appState.messages.set({});
  appState.typingByChannel.set({});
  appState.connectionStatus.set('disconnected');
  appState.connectedPeers.set([]);
  appState.myPeerId.set('me-peer');
  appState.myAlias.set('Me');
}

function createController(): MobileController {
  (globalThis as any).__MockTransport = MockTransport;
  const controller = new MobileController();

  const persistent = controller.persistentStore as any;
  persistent.saveMessage = async () => {};
  persistent.saveMessages = async () => {};
  persistent.saveDirectConversation = async () => {};
  persistent.saveWorkspace = async () => {};
  persistent.saveSetting = async () => {};
  persistent.saveContact = async () => {};

  // resolvePeerPublicKey is allowed to fail; handleJoinRequest then falls back
  // to the member's advertised publicKey.
  (controller as any).resolvePeerPublicKey = async () => null;

  return controller;
}

function joinRequest(peerId: string, inviteCode: string, opts: { inviteId?: string; maxUses?: number }) {
  return {
    type: 'join-request' as const,
    inviteCode,
    inviteId: opts.inviteId,
    maxUses: opts.maxUses,
    member: {
      peerId,
      alias: peerId,
      publicKey: `${peerId}-pub`,
      joinedAt: Date.now(),
      role: 'member' as const,
    },
  };
}

function rejectionsTo(transport: MockTransport, peerId: string): string[] {
  return transport.sent
    .filter((e) => e.peerId === peerId && e.payload?.sync?.type === 'join-rejected')
    .map((e) => e.payload.sync.reason as string);
}

function acceptedTo(transport: MockTransport, peerId: string): boolean {
  return transport.sent.some(
    (e) => e.peerId === peerId && e.payload?.sync?.type === 'join-accepted',
  );
}

describe('MobileController host-side maxUses (INV-MAXUSES)', () => {
  beforeEach(() => {
    resetStores();
  });

  test('a second distinct joiner beyond maxUses=1 is rejected authoritatively', async () => {
    const controller = createController();
    const transport = (controller as any).transport as MockTransport;

    const ws = controller.workspaceManager.createWorkspace('Alpha', 'me-peer', 'Me', 'pub-me');

    // Bob consumes the single use.
    await (controller as any).handleJoinRequest('bob', joinRequest('bob', ws.inviteCode, { inviteId: 'inv-1', maxUses: 1 }));
    expect(acceptedTo(transport, 'bob')).toBe(true);
    expect(controller.workspaceManager.getWorkspace(ws.id)!.members.some((m) => m.peerId === 'bob')).toBe(true);

    // Carol presents the same invite — must be rejected for max uses.
    await (controller as any).handleJoinRequest('carol', joinRequest('carol', ws.inviteCode, { inviteId: 'inv-1', maxUses: 1 }));
    const carolRejections = rejectionsTo(transport, 'carol');
    expect(carolRejections.some((r) => r.includes('maximum uses'))).toBe(true);

    // Authoritative: Carol is NOT a member.
    expect(controller.workspaceManager.getWorkspace(ws.id)!.members.some((m) => m.peerId === 'carol')).toBe(false);
  });

  test('an already-joined member re-joining does not consume a use', async () => {
    const controller = createController();
    const transport = (controller as any).transport as MockTransport;

    const ws = controller.workspaceManager.createWorkspace('Alpha', 'me-peer', 'Me', 'pub-me');

    // Bob joins (use 1 of 2).
    await (controller as any).handleJoinRequest('bob', joinRequest('bob', ws.inviteCode, { inviteId: 'inv-2', maxUses: 2 }));
    expect(acceptedTo(transport, 'bob')).toBe(true);

    // Bob re-joins — must not burn the remaining use.
    await (controller as any).handleJoinRequest('bob', joinRequest('bob', ws.inviteCode, { inviteId: 'inv-2', maxUses: 2 }));

    // Carol can still claim the second use.
    await (controller as any).handleJoinRequest('carol', joinRequest('carol', ws.inviteCode, { inviteId: 'inv-2', maxUses: 2 }));
    expect(acceptedTo(transport, 'carol')).toBe(true);
    expect(controller.workspaceManager.getWorkspace(ws.id)!.members.some((m) => m.peerId === 'carol')).toBe(true);
  });

  test('unlimited invite (no maxUses) admits multiple joiners', async () => {
    const controller = createController();
    const transport = (controller as any).transport as MockTransport;

    const ws = controller.workspaceManager.createWorkspace('Alpha', 'me-peer', 'Me', 'pub-me');

    await (controller as any).handleJoinRequest('bob', joinRequest('bob', ws.inviteCode, { inviteId: 'inv-open' }));
    await (controller as any).handleJoinRequest('carol', joinRequest('carol', ws.inviteCode, { inviteId: 'inv-open' }));

    expect(acceptedTo(transport, 'bob')).toBe(true);
    expect(acceptedTo(transport, 'carol')).toBe(true);
    expect(rejectionsTo(transport, 'carol')).toHaveLength(0);
  });
});
