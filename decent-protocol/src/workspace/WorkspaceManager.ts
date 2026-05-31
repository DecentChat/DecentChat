/**
 * WorkspaceManager - CRUD for workspaces, channels, DMs
 *
 * All state is local (IndexedDB) and synced P2P.
 * No server involved.
 */

import type {
  Workspace,
  WorkspaceMember,
  Channel,
  WorkspacePermissions,
  WorkspaceBan,
  ChannelAccessPolicy,
  PeerCapabilitySet,
} from './types';
import { DEFAULT_WORKSPACE_PERMISSIONS } from './types';

export class WorkspaceManager {
  private workspaces = new Map<string, Workspace>();
  private connectedPeerIdsResolver?: () => Iterable<string>;

  // === Workspace CRUD ===

  createWorkspace(
    name: string,
    myPeerId: string,
    myAlias: string,
    myPublicKey: string,
    opts?: { workspaceId?: string; inviteCode?: string },
  ): Workspace {
    const workspaceId = opts?.workspaceId || this.generateId();
    const workspace: Workspace = {
      id: workspaceId,
      name,
      inviteCode: opts?.inviteCode || this.generateInviteCode(),
      createdBy: myPeerId,
      createdAt: Date.now(),
      members: [
        {
          peerId: myPeerId,
          alias: myAlias,
          publicKey: myPublicKey,
          joinedAt: Date.now(),
          role: 'owner',
          allowWorkspaceDMs: true,
        },
      ],
      channels: [],
      permissions: { ...DEFAULT_WORKSPACE_PERMISSIONS },
      bans: [],
    };

    // Auto-create #general channel
    const general: Channel = {
      id: this.generateId(),
      workspaceId: workspace.id,
      name: 'general',
      type: 'channel',
      deliveryContract: 'bounded-gossip-v1',
      members: [myPeerId],
      accessPolicy: { mode: 'public-workspace' },
      createdBy: myPeerId,
      createdAt: Date.now(),
    };

    workspace.channels.push(general);
    this.workspaces.set(workspace.id, workspace);

    return workspace;
  }

  getWorkspace(id: string): Workspace | undefined {
    return this.workspaces.get(id);
  }

  getAllWorkspaces(): Workspace[] {
    return Array.from(this.workspaces.values());
  }

  /**
   * Register a resolver for currently connected peer IDs.
   * The resolver is intentionally ephemeral runtime state and is not persisted.
   */
  setConnectedPeerIdsResolver(resolver?: (() => Iterable<string>) | null): void {
    this.connectedPeerIdsResolver = typeof resolver === 'function' ? resolver : undefined;
  }

  /**
   * Return a bounded list of currently connected peers that are members of the workspace.
   * Exclusions are applied before bounding.
   */
  getBoundedRelayPeers(
    workspaceId: string,
    excludePeerIds: Iterable<string> = [],
    maxCount = Number.POSITIVE_INFINITY,
  ): string[] {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return [];

    const normalizedCap = Number.isFinite(maxCount)
      ? Math.max(0, Math.floor(maxCount))
      : Number.MAX_SAFE_INTEGER;
    if (normalizedCap === 0) return [];

    const memberPeerIds = new Set<string>();
    for (const member of workspace.members) {
      if (typeof member.peerId === 'string' && member.peerId.length > 0) {
        memberPeerIds.add(member.peerId);
      }
      if (Array.isArray(member.devices)) {
        for (const device of member.devices) {
          if (typeof device?.peerId === 'string' && device.peerId.length > 0) {
            memberPeerIds.add(device.peerId);
          }
        }
      }
    }

    const excluded = new Set<string>();
    for (const peerId of excludePeerIds) {
      if (typeof peerId === 'string' && peerId.length > 0) {
        excluded.add(peerId);
      }
    }

    const connectedPeerIds = this.connectedPeerIdsResolver?.() ?? [];
    const selected: string[] = [];
    const selectedSet = new Set<string>();
    for (const peerId of connectedPeerIds) {
      if (typeof peerId !== 'string' || peerId.length === 0) continue;
      if (excluded.has(peerId)) continue;
      if (!memberPeerIds.has(peerId)) continue;
      if (selectedSet.has(peerId)) continue;
      selectedSet.add(peerId);
      selected.push(peerId);
      if (selected.length >= normalizedCap) break;
    }

    return selected;
  }

  setPeerCapabilities(workspaceId: string, peerId: string, capabilities?: PeerCapabilitySet): void {
    if (!peerId) return;
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return;

    if (!capabilities) {
      if (workspace.peerCapabilities) {
        delete workspace.peerCapabilities[peerId];
        if (Object.keys(workspace.peerCapabilities).length === 0) {
          delete workspace.peerCapabilities;
        }
      }
      return;
    }

    if (!workspace.peerCapabilities) {
      workspace.peerCapabilities = {};
    }
    workspace.peerCapabilities[peerId] = this.normalizePeerCapabilitySet(capabilities);
  }

  getPeerCapabilities(workspaceId: string, peerId: string): PeerCapabilitySet | undefined {
    if (!peerId) return undefined;
    const workspace = this.workspaces.get(workspaceId);
    return workspace?.peerCapabilities?.[peerId];
  }

  clearPeerCapabilities(peerId: string): void {
    if (!peerId) return;
    for (const workspace of this.workspaces.values()) {
      if (!workspace.peerCapabilities?.[peerId]) continue;
      delete workspace.peerCapabilities[peerId];
      if (Object.keys(workspace.peerCapabilities).length === 0) {
        delete workspace.peerCapabilities;
      }
    }
  }

  deleteWorkspace(id: string, requesterId: string): boolean {
    const workspace = this.workspaces.get(id);
    if (!workspace) return false;
    if (!this.isOwner(id, requesterId)) return false;

    this.workspaces.delete(id);
    return true;
  }

  /** Remove a workspace by ID without ownership check (for internal sync remapping). */
  removeWorkspace(id: string): void {
    this.workspaces.delete(id);
  }

  // === Permission Checks ===

  /** Get the effective permissions for a workspace (with backward-compat defaults). */
  getPermissions(workspaceId: string): WorkspacePermissions {
    const workspace = this.workspaces.get(workspaceId);
    const perms = workspace?.permissions ?? { ...DEFAULT_WORKSPACE_PERMISSIONS };
    return {
      ...perms,
      revokedInviteIds: Array.isArray(perms.revokedInviteIds) ? [...new Set(perms.revokedInviteIds)] : [],
    };
  }

  /** Update workspace permissions. Only Owner or Admin can do this. */
  updatePermissions(
    workspaceId: string,
    actorPeerId: string,
    permissions: Partial<WorkspacePermissions>,
  ): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };
    if (!this.isAdmin(workspaceId, actorPeerId)) {
      return { success: false, error: 'Only admins and owners can change workspace settings' };
    }

    const next = {
      ...(workspace.permissions ?? { ...DEFAULT_WORKSPACE_PERMISSIONS }),
      ...permissions,
    } as WorkspacePermissions;

    if (permissions.revokedInviteIds !== undefined) {
      next.revokedInviteIds = Array.from(new Set(
        permissions.revokedInviteIds
          .map((id) => String(id || '').trim())
          .filter((id) => id.length > 0),
      ));
    } else {
      next.revokedInviteIds = Array.isArray(next.revokedInviteIds) ? [...new Set(next.revokedInviteIds)] : [];
    }

    workspace.permissions = next;
    return { success: true };
  }

  /** Update workspace name/description. Only Owner or Admin can do this. */
  updateWorkspaceInfo(
    workspaceId: string,
    actorPeerId: string,
    updates: { name?: string; description?: string },
  ): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };
    if (!this.isAdmin(workspaceId, actorPeerId)) {
      return { success: false, error: 'Only admins and owners can change workspace info' };
    }

    if (updates.name !== undefined) workspace.name = updates.name;
    if (updates.description !== undefined) workspace.description = updates.description;
    return { success: true };
  }

  isOwner(workspaceId: string, peerId: string): boolean {
    const member = this.getMember(workspaceId, peerId);
    return member?.role === 'owner';
  }

  isAdmin(workspaceId: string, peerId: string): boolean {
    const member = this.getMember(workspaceId, peerId);
    return member?.role === 'owner' || member?.role === 'admin';
  }

  canCreateChannel(workspaceId: string, peerId: string): boolean {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return false;
    const member = workspace.members.find(m => m.peerId === peerId);
    if (!member) return false;

    // Product policy: only owner/admin can create channels.
    return this.isAdmin(workspaceId, peerId);
  }

  canRemoveChannel(workspaceId: string, peerId: string): boolean {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return false;
    const member = workspace.members.find(m => m.peerId === peerId);
    if (!member) return false;

    // Product policy: only owner/admin can remove channels.
    return this.isAdmin(workspaceId, peerId);
  }

  canInviteMembers(workspaceId: string, peerId: string): boolean {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return false;
    const member = workspace.members.find(m => m.peerId === peerId);
    if (!member) return false;

    const perms = workspace.permissions ?? DEFAULT_WORKSPACE_PERMISSIONS;
    if (perms.whoCanInviteMembers === 'everyone') return true;
    return this.isAdmin(workspaceId, peerId);
  }

  isInviteRevoked(workspaceId: string, inviteId?: string): boolean {
    if (!inviteId) return false;
    const perms = this.getPermissions(workspaceId);
    return (perms.revokedInviteIds || []).includes(inviteId);
  }

  canRemoveMember(workspaceId: string, actorPeerId: string, targetPeerId: string): boolean {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return false;

    const actor = workspace.members.find(m => m.peerId === actorPeerId);
    const target = workspace.members.find(m => m.peerId === targetPeerId);
    if (!actor || !target) return false;

    // Cannot remove an owner
    if (target.role === 'owner') return false;
    // Owner and Admin can remove non-owners
    return actor.role === 'owner' || actor.role === 'admin';
  }

  canPromoteMember(workspaceId: string, actorPeerId: string): boolean {
    // Only owners can promote members
    return this.isOwner(workspaceId, actorPeerId);
  }

  // === Role Management ===

  promoteMember(
    workspaceId: string,
    actorPeerId: string,
    targetPeerId: string,
    newRole: 'admin' | 'owner',
  ): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    const actor = workspace.members.find(m => m.peerId === actorPeerId);
    const target = workspace.members.find(m => m.peerId === targetPeerId);
    if (!actor || !target) return { success: false, error: 'Member not found' };

    // Only owner can promote
    if (actor.role !== 'owner') {
      return { success: false, error: 'Only the owner can promote members' };
    }

    // Admin cannot promote to owner
    if (newRole === 'owner') {
      return { success: false, error: 'Cannot promote to owner — use ownership transfer instead' };
    }

    // Cannot promote someone who is already that role or higher
    if (target.role === 'owner' || target.role === 'admin') {
      return { success: false, error: `Member is already ${target.role}` };
    }

    target.role = newRole;
    return { success: true };
  }

  demoteMember(
    workspaceId: string,
    actorPeerId: string,
    targetPeerId: string,
  ): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    const actor = workspace.members.find(m => m.peerId === actorPeerId);
    const target = workspace.members.find(m => m.peerId === targetPeerId);
    if (!actor || !target) return { success: false, error: 'Member not found' };

    // Only owner can demote
    if (actor.role !== 'owner') {
      return { success: false, error: 'Only the owner can demote members' };
    }

    // Cannot demote an owner
    if (target.role === 'owner') {
      return { success: false, error: 'Cannot demote the owner' };
    }

    // Cannot demote a regular member further
    if (target.role === 'member') {
      return { success: false, error: 'Member is already a regular member' };
    }

    target.role = 'member';
    return { success: true };
  }

  // === Member Management ===

  addMember(workspaceId: string, member: WorkspaceMember): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    if (workspace.members.find(m => m.peerId === member.peerId)) {
      return { success: false, error: 'Member already exists' };
    }

    if (this.isBanned(workspaceId, member.peerId)) {
      return { success: false, error: 'Peer is banned from this workspace' };
    }

    const normalizedMember: WorkspaceMember = {
      ...member,
      allowWorkspaceDMs: member.allowWorkspaceDMs !== false,
      companySim: member.companySim,
    };

    workspace.members.push(normalizedMember);

    // For scalable public-workspace channels, access is policy-derived.
    // Do not mutate explicit member arrays on each join.
    for (const channel of workspace.channels) {
      if (channel.type === 'channel' && !this.isPublicWorkspaceChannel(channel) && !channel.members.includes(normalizedMember.peerId)) {
        channel.members.push(normalizedMember.peerId);
      }
    }

    return { success: true };
  }

  removeMember(workspaceId: string, peerId: string, requesterId: string): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    if (!this.canRemoveMember(workspaceId, requesterId, peerId)) {
      const target = workspace.members.find(m => m.peerId === peerId);
      if (target?.role === 'owner') return { success: false, error: 'Cannot remove owner' };
      return { success: false, error: 'Only owner or admin can remove members' };
    }

    workspace.members = workspace.members.filter(m => m.peerId !== peerId);

    // Remove from channels with explicit membership. Public-workspace channels derive access
    // from workspace membership and do not require per-channel array churn.
    for (const channel of workspace.channels) {
      if (!this.isPublicWorkspaceChannel(channel)) {
        channel.members = channel.members.filter(id => id !== peerId);
      }
    }

    return { success: true };
  }

  banMember(
    workspaceId: string,
    targetPeerId: string,
    requesterId: string,
    opts?: { durationMs?: number; reason?: string },
  ): { success: boolean; error?: string; ban?: WorkspaceBan } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    if (!this.canRemoveMember(workspaceId, requesterId, targetPeerId)) {
      const target = workspace.members.find(m => m.peerId === targetPeerId);
      if (target?.role === 'owner') return { success: false, error: 'Cannot ban owner' };
      return { success: false, error: 'Only owner or admin can ban members' };
    }

    workspace.bans = workspace.bans || [];
    // Replace existing ban if present.
    workspace.bans = workspace.bans.filter((b) => b.peerId !== targetPeerId);

    const now = Date.now();
    const durationMs = opts?.durationMs;
    const ban: WorkspaceBan = {
      peerId: targetPeerId,
      bannedBy: requesterId,
      bannedAt: now,
      ...(Number.isFinite(durationMs) && durationMs! > 0 ? { expiresAt: now + durationMs! } : {}),
      ...(opts?.reason ? { reason: opts.reason } : {}),
    };
    workspace.bans.push(ban);

    // Also remove from active membership/channel lists.
    workspace.members = workspace.members.filter(m => m.peerId !== targetPeerId);
    for (const channel of workspace.channels) {
      if (!this.isPublicWorkspaceChannel(channel)) {
        channel.members = channel.members.filter(id => id !== targetPeerId);
      }
    }

    return { success: true, ban };
  }

  unbanMember(workspaceId: string, targetPeerId: string, requesterId: string): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    if (!this.isAdmin(workspaceId, requesterId)) {
      return { success: false, error: 'Only owner or admin can unban members' };
    }

    workspace.bans = (workspace.bans || []).filter((b) => b.peerId !== targetPeerId);
    return { success: true };
  }

  isBanned(workspaceId: string, peerId: string): boolean {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return false;

    const bans = workspace.bans || [];
    const now = Date.now();
    let hasActiveBan = false;

    // prune expired bans lazily
    workspace.bans = bans.filter((ban) => {
      const expired = Number.isFinite(ban.expiresAt) && (ban.expiresAt as number) <= now;
      if (expired) return false;
      if (ban.peerId === peerId) hasActiveBan = true;
      return true;
    });

    return hasActiveBan;
  }

  getMember(workspaceId: string, peerId: string): WorkspaceMember | undefined {
    const workspace = this.workspaces.get(workspaceId);
    return workspace?.members.find(m => m.peerId === peerId);
  }

  /** Look up a workspace member by their canonical identityId. */
  getMemberByIdentity(workspaceId: string, identityId: string): WorkspaceMember | undefined {
    const workspace = this.workspaces.get(workspaceId);
    return workspace?.members.find(m => m.identityId === identityId);
  }

  // === Channel Management ===

  createChannel(
    workspaceId: string,
    name: string,
    createdBy: string,
    type: 'channel' | 'dm' = 'channel',
    members?: string[]
  ): { success: boolean; channel?: Channel; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    // Check creator is a member
    if (!workspace.members.find(m => m.peerId === createdBy)) {
      return { success: false, error: 'Not a workspace member' };
    }

    // Check channel creation permission (skip for DMs)
    if (type === 'channel' && !this.canCreateChannel(workspaceId, createdBy)) {
      return { success: false, error: 'Only admins can create channels' };
    }

    // Check channel name uniqueness (for non-DMs)
    if (type === 'channel' && workspace.channels.find(c => c.name === name && c.type === 'channel')) {
      return { success: false, error: `Channel #${name} already exists` };
    }

    const accessPolicy: ChannelAccessPolicy | undefined = type === 'dm'
      ? { mode: 'dm', explicitMemberPeerIds: members || [createdBy] }
      : (members
        ? { mode: 'explicit', explicitMemberPeerIds: [...members] }
        : { mode: 'public-workspace' });

    const channel: Channel = {
      id: this.generateId(),
      workspaceId,
      name,
      type,
      deliveryContract: this.resolveDeliveryContract({ type, accessPolicy }),
      members: members || workspace.members.map(m => m.peerId),
      accessPolicy,
      createdBy,
      createdAt: Date.now(),
    };

    workspace.channels.push(channel);
    return { success: true, channel };
  }

  getChannel(workspaceId: string, channelId: string): Channel | undefined {
    const workspace = this.workspaces.get(workspaceId);
    return workspace?.channels.find(c => c.id === channelId);
  }

  getChannels(workspaceId: string): Channel[] {
    const workspace = this.workspaces.get(workspaceId);
    return workspace?.channels.filter(c => c.type === 'channel') || [];
  }

  removeChannel(workspaceId: string, channelId: string, removedBy: string): { success: boolean; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    if (!this.canRemoveChannel(workspaceId, removedBy)) {
      return { success: false, error: 'Only admins can remove channels' };
    }

    const channel = workspace.channels.find(c => c.id === channelId);
    if (!channel) return { success: false, error: 'Channel not found' };

    if (channel.type !== 'channel') {
      return { success: false, error: 'Only regular channels can be removed' };
    }

    // Protect system default channel for now.
    if (channel.name === 'general') {
      return { success: false, error: 'Cannot remove #general channel' };
    }

    workspace.channels = workspace.channels.filter(c => c.id !== channelId);
    return { success: true };
  }

  // === DM Management ===

  createDM(workspaceId: string, peerId1: string, peerId2: string): { success: boolean; channel?: Channel; error?: string } {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return { success: false, error: 'Workspace not found' };

    // Check if DM already exists between these two
    const existingDM = workspace.channels.find(c =>
      c.type === 'dm' &&
      c.members.length === 2 &&
      c.members.includes(peerId1) &&
      c.members.includes(peerId2)
    );

    if (existingDM) {
      return { success: true, channel: existingDM };
    }

    // Get aliases for DM name
    const member1 = workspace.members.find(m => m.peerId === peerId1);
    const member2 = workspace.members.find(m => m.peerId === peerId2);
    if (!member1 || !member2) return { success: false, error: 'Members not found in workspace' };

    return this.createChannel(
      workspaceId,
      `${member1.alias}, ${member2.alias}`,
      peerId1,
      'dm',
      [peerId1, peerId2]
    );
  }

  getDMs(workspaceId: string, peerId: string): Channel[] {
    const workspace = this.workspaces.get(workspaceId);
    return workspace?.channels.filter(c => c.type === 'dm' && c.members.includes(peerId)) || [];
  }

  isPublicWorkspaceChannel(channel: Channel): boolean {
    return this.resolveDeliveryContract(channel) === 'bounded-gossip-v1';
  }

  isMemberAllowedInChannel(workspaceId: string, channelId: string, peerId: string): boolean {
    const workspace = this.workspaces.get(workspaceId);
    if (!workspace) return false;

    const member = workspace.members.find(m => m.peerId === peerId);
    if (!member) return false;

    const channel = workspace.channels.find(c => c.id === channelId);
    if (!channel) return false;

    if (channel.type === 'dm') {
      return channel.members.includes(peerId);
    }

    switch (channel.accessPolicy?.mode) {
      case 'public-workspace':
        return true;
      case 'role-gated':
        return channel.accessPolicy.roles?.includes(member.role) ?? false;
      case 'explicit':
        return channel.accessPolicy.explicitMemberPeerIds?.includes(peerId) ?? channel.members.includes(peerId);
      case 'group':
        // Group resolution is not implemented yet; explicit members remain compatibility fallback.
        return channel.accessPolicy.explicitMemberPeerIds?.includes(peerId) ?? channel.members.includes(peerId);
      default:
        return channel.members.includes(peerId);
    }
  }

  // === Invite / Join ===

  validateInviteCode(inviteCode: string): Workspace | undefined {
    for (const workspace of this.workspaces.values()) {
      if (workspace.inviteCode === inviteCode) return workspace;
    }
    return undefined;
  }

  // === Sync ===

  /**
   * Import a full workspace (from sync)
   */
  importWorkspace(workspace: Workspace): void {
    // Ensure backward-compat: old workspaces without permissions get defaults
    if (!workspace.permissions) {
      workspace.permissions = { ...DEFAULT_WORKSPACE_PERMISSIONS };
    } else {
      workspace.permissions = {
        ...DEFAULT_WORKSPACE_PERMISSIONS,
        ...workspace.permissions,
        revokedInviteIds: Array.isArray(workspace.permissions.revokedInviteIds)
          ? [...new Set(workspace.permissions.revokedInviteIds)]
          : [],
      };
    }
    // Normalize legacy roles: old workspaces only had 'owner' | 'member'
    for (const member of workspace.members) {
      if (member.role !== 'owner' && member.role !== 'admin' && member.role !== 'member') {
        member.role = 'member';
      }
      // Backward compatibility: missing preference means allowed.
      if (typeof member.allowWorkspaceDMs !== 'boolean') {
        member.allowWorkspaceDMs = true;
      }
    }

    // Backward compat: ensure ban list exists and drop obviously invalid entries.
    workspace.bans = Array.isArray(workspace.bans)
      ? workspace.bans.filter((ban: any) => !!ban && typeof ban.peerId === 'string' && typeof ban.bannedBy === 'string' && typeof ban.bannedAt === 'number')
      : [];

    for (const channel of workspace.channels) {
      (channel as any).deliveryContract = this.resolveDeliveryContract(channel);
    }

    this.workspaces.set(workspace.id, workspace);
  }

  /**
   * Export workspace for sync
   */
  exportWorkspace(workspaceId: string): Workspace | undefined {
    return this.workspaces.get(workspaceId);
  }

  // === Helpers ===

  private generateId(): string {
    return crypto.randomUUID();
  }

  private generateInviteCode(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // No ambiguous chars
    let code = '';
    for (let i = 0; i < 8; i++) {
      code += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return code;
  }

  private normalizePeerCapabilitySet(capabilities: PeerCapabilitySet): PeerCapabilitySet {
    const directoryShardPrefixes = (capabilities.directory?.shardPrefixes ?? [])
      .map((value) => String(value || '').trim())
      .filter((value) => value.length > 0);
    const relayChannels = (capabilities.relay?.channels ?? [])
      .map((value) => String(value || '').trim())
      .filter((value) => value.length > 0);
    const retentionDays = capabilities.archive?.retentionDays;

    const normalized: PeerCapabilitySet = {};
    if (directoryShardPrefixes.length > 0) {
      normalized.directory = { shardPrefixes: [...new Set(directoryShardPrefixes)] };
    }
    if (relayChannels.length > 0) {
      normalized.relay = { channels: [...new Set(relayChannels)] };
    }
    if (typeof retentionDays === 'number' && Number.isFinite(retentionDays)) {
      normalized.archive = { retentionDays };
    }
    if (capabilities.archive && !normalized.archive) {
      normalized.archive = {};
    }
    if (capabilities.presenceAggregator === true) {
      normalized.presenceAggregator = true;
    }
    return normalized;
  }

  private resolveDeliveryContract(
    channel: Pick<Channel, 'type'> & Partial<Pick<Channel, 'accessPolicy' | 'deliveryContract'>>,
  ): 'direct-members-v1' | 'bounded-gossip-v1' {
    if (channel.deliveryContract === 'direct-members-v1' || channel.deliveryContract === 'bounded-gossip-v1') {
      return channel.deliveryContract;
    }
    if (channel.type === 'channel' && channel.accessPolicy?.mode === 'public-workspace') {
      return 'bounded-gossip-v1';
    }
    return 'direct-members-v1';
  }
}
