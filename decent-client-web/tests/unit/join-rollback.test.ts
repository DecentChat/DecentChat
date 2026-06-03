/**
 * Web join-rollback fake-timer coverage (JOIN-WEB-EMPTY-NOTEST).
 *
 * joinWorkspace() creates a provisional local workspace and arms a 30s
 * validation timer. If no authoritative workspace-state arrives, the timer
 * fires rollbackUnvalidatedJoin(): the workspace is removed, a "Could not join"
 * toast is shown, and the active workspace falls back to a surviving one. The
 * inverse: markJoinValidated() (driven by an arriving snapshot) clears the
 * timer so rollback never fires.
 *
 * These exercise the REAL schedulePendingJoinValidation path with fake timers
 * — the existing bootstrap suite stubs it out.
 */

import { afterEach, describe, expect, mock, test } from 'bun:test';
import { ChatController } from '../../src/app/ChatController';

function makeController() {
  const removed: string[] = [];
  const toasts: Array<{ msg: string; kind: string }> = [];

  const provisionalWs: any = {
    id: 'ws-provisional',
    name: 'Provisional Team',
    inviteCode: 'PROV1234',
    channels: [{ id: 'ch-prov', name: 'general', type: 'channel' }],
    members: [{ peerId: 'me-peer', role: 'member' }],
  };
  const survivingWs: any = {
    id: 'ws-surviving',
    name: 'Home',
    inviteCode: 'HOME1234',
    channels: [{ id: 'ch-home', name: 'general', type: 'channel' }],
    members: [{ peerId: 'me-peer', role: 'owner' }],
  };

  const workspaces = new Map<string, any>([
    [provisionalWs.id, provisionalWs],
    [survivingWs.id, survivingWs],
  ]);

  const ctrl = Object.create(ChatController.prototype) as any;
  ctrl.state = {
    myPeerId: 'me-peer',
    activeWorkspaceId: provisionalWs.id,
    activeChannelId: 'ch-prov',
    workspaceAliases: {},
  };
  ctrl.pendingJoinValidationTimers = new Map();
  ctrl.messageStore = { clearChannel: mock(() => {}) };
  ctrl.messageCRDTs = new Map();
  ctrl.persistentStore = {
    getChannelMessages: mock(async () => []),
    deleteMessages: mock(async () => {}),
    deleteWorkspace: mock(async () => {}),
    saveSetting: mock(async () => {}),
  };
  ctrl.manifestStore = { removeWorkspace: mock(async () => {}) };
  ctrl.publicWorkspaceController = { removeWorkspace: mock(async () => {}) };
  ctrl.workspaceManager = {
    getWorkspace: mock((id: string) => workspaces.get(id) ?? null),
    getAllWorkspaces: mock(() => [...workspaces.values()]),
    removeWorkspace: mock((id: string) => { removed.push(id); workspaces.delete(id); }),
  };
  ctrl.ui = {
    showToast: mock((msg: string, kind: string) => { toasts.push({ msg, kind }); }),
    updateWorkspaceRail: mock(() => {}),
    updateSidebar: mock(() => {}),
    updateChannelHeader: mock(() => {}),
    renderMessages: mock(() => {}),
    updateComposePlaceholder: mock(() => {}),
  };

  return { ctrl, removed, toasts, provisionalWs, survivingWs, workspaces };
}

describe('ChatController join rollback (JOIN-WEB-EMPTY-NOTEST)', () => {
  afterEach(() => {
    // Restore real timers between tests.
    if ((globalThis as any).__restoreTimers) {
      (globalThis as any).__restoreTimers();
      delete (globalThis as any).__restoreTimers;
    }
  });

  test('advancing JOIN_VALIDATION_TIMEOUT_MS removes the workspace, toasts, and falls back', async () => {
    const realSetTimeout = globalThis.setTimeout;
    let captured: (() => void) | null = null;
    (globalThis as any).setTimeout = ((fn: () => void) => {
      captured = fn;
      return 123 as any;
    }) as typeof setTimeout;
    (globalThis as any).__restoreTimers = () => { (globalThis as any).setTimeout = realSetTimeout; };

    const { ctrl, removed, toasts } = makeController();
    // Active workspace is the provisional one; after rollback it must fall back.
    ctrl.state.activeWorkspaceId = null;

    (ctrl as any).schedulePendingJoinValidation('ws-provisional');
    expect(ctrl.pendingJoinValidationTimers.has('ws-provisional')).toBe(true);
    expect(captured).toBeTruthy();

    // Fire the validation timeout. The scheduled callback kicks off the async
    // rollbackUnvalidatedJoin() (fire-and-forget), so flush microtasks until it
    // settles.
    captured!();
    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(removed).toContain('ws-provisional');
    expect(toasts.some((t) => t.msg.includes('Could not join') && t.kind === 'error')).toBe(true);
    // Active workspace fell back to the surviving workspace.
    expect(ctrl.state.activeWorkspaceId).toBe('ws-surviving');
    expect(ctrl.pendingJoinValidationTimers.has('ws-provisional')).toBe(false);
  });

  test('markJoinValidated clears the timer so rollback never fires', async () => {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    let captured: (() => void) | null = null;
    let clearedId: any = null;
    (globalThis as any).setTimeout = ((fn: () => void) => { captured = fn; return 777 as any; }) as typeof setTimeout;
    (globalThis as any).clearTimeout = ((id: any) => { clearedId = id; }) as typeof clearTimeout;
    (globalThis as any).__restoreTimers = () => {
      (globalThis as any).setTimeout = realSetTimeout;
      (globalThis as any).clearTimeout = realClearTimeout;
    };

    const { ctrl, removed } = makeController();

    (ctrl as any).schedulePendingJoinValidation('ws-provisional');
    expect(ctrl.pendingJoinValidationTimers.has('ws-provisional')).toBe(true);

    // An authoritative snapshot arrives → validation confirmed → timer cleared.
    (ctrl as any).markJoinValidated('ws-provisional');
    expect(clearedId).toBe(777);
    expect(ctrl.pendingJoinValidationTimers.has('ws-provisional')).toBe(false);

    // Even if the (already-cleared) timeout callback were to fire, rollback must
    // be a no-op because the workspace is no longer pending.
    if (captured) await captured!();
    await Promise.resolve();
    expect(removed).not.toContain('ws-provisional');
  });
});
