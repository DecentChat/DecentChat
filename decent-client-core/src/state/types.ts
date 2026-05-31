export interface CoreAppState {
  myPeerId: string;
  myAlias: string;
  /** Per-workspace display name overrides; falls back to myAlias */
  workspaceAliases: Record<string, string>;
  connectedPeers: Set<string>;
  /** Peers where a connect() call is in flight but the connection is not open yet */
  connectingPeers: Set<string>;
  readyPeers: Set<string>;
  activeWorkspaceId: string | null;
  activeChannelId: string | null;
  activeThreadId: string | null;
  /** When viewing a standalone DM (not a workspace DM), this is set */
  activeDirectConversationId: string | null;
}
