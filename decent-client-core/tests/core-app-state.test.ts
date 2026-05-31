import { describe, expect, test } from 'bun:test';
import { createCoreAppState } from '../src/state/createCoreAppState';

describe('createCoreAppState', () => {
  test('returns clean default state values', () => {
    const state = createCoreAppState();

    expect(state.myPeerId).toBe('');
    expect(state.myAlias).toBe('');
    expect(state.workspaceAliases).toEqual({});
    expect(state.activeWorkspaceId).toBeNull();
    expect(state.activeChannelId).toBeNull();
    expect(state.activeThreadId).toBeNull();
    expect(state.activeDirectConversationId).toBeNull();
    expect(state.connectedPeers.size).toBe(0);
    expect(state.connectingPeers.size).toBe(0);
    expect(state.readyPeers.size).toBe(0);
  });

  test('creates fresh sets and applies overrides', () => {
    const first = createCoreAppState();
    const second = createCoreAppState();
    first.connectedPeers.add('peer-a');

    expect(second.connectedPeers.has('peer-a')).toBe(false);

    const customConnected = new Set(['peer-b']);
    const overridden = createCoreAppState({
      myPeerId: 'me',
      activeWorkspaceId: 'ws-1',
      connectedPeers: customConnected,
    });

    expect(overridden.myPeerId).toBe('me');
    expect(overridden.activeWorkspaceId).toBe('ws-1');
    expect(overridden.connectedPeers).toBe(customConnected);
  });
});
