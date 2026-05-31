import type { CoreAppState } from './types';

export function createCoreAppState(overrides: Partial<CoreAppState> = {}): CoreAppState {
  return {
    myPeerId: overrides.myPeerId ?? '',
    myAlias: overrides.myAlias ?? '',
    workspaceAliases: overrides.workspaceAliases ?? {},
    connectedPeers: overrides.connectedPeers ?? new Set<string>(),
    connectingPeers: overrides.connectingPeers ?? new Set<string>(),
    readyPeers: overrides.readyPeers ?? new Set<string>(),
    activeWorkspaceId: overrides.activeWorkspaceId ?? null,
    activeChannelId: overrides.activeChannelId ?? null,
    activeThreadId: overrides.activeThreadId ?? null,
    activeDirectConversationId: overrides.activeDirectConversationId ?? null,
  };
}
