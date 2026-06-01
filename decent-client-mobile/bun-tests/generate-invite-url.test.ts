import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { MobileController } from '../src/app/MobileController';
import * as appState from '../src/stores/appState';
import {
  CryptoManager,
  InviteURI,
  verifyInviteSignature,
  type KeyPair,
  type Workspace,
} from '@decentchat/protocol';

/**
 * Builds a MobileController stub with just enough wiring for generateInviteURL:
 * a real CryptoManager + ECDSA keypair (so signatures actually verify), a
 * workspace manager, and a transport without live signaling (forces the
 * default-server fallback). Runs under happy-dom so window/location exist.
 */
async function makeController(opts: {
  workspace?: Workspace | undefined;
  canInvite?: boolean;
  myPeerId?: string;
} = {}): Promise<{ ctrl: any; signingKeyPair: KeyPair; ecdhKeyPair: KeyPair }> {
  const ctrl = Object.create(MobileController.prototype) as any;

  const cryptoManager = new CryptoManager();
  const ecdhKeyPair = await cryptoManager.generateKeyPair();
  const signingKeyPair = await cryptoManager.generateSigningKeyPair();

  ctrl.cryptoManager = cryptoManager;
  ctrl.myPublicKey = await cryptoManager.exportPublicKey(ecdhKeyPair.publicKey);
  ctrl.mySigningPublicKey = await cryptoManager.exportPublicKey(signingKeyPair.publicKey);

  ctrl.keyStore = {
    getECDSAKeyPair: mock(async () => signingKeyPair),
  };

  ctrl.workspaceManager = {
    getWorkspace: mock((id: string) => (opts.workspace && opts.workspace.id === id ? opts.workspace : undefined)),
    canInviteMembers: mock(() => opts.canInvite ?? true),
  };

  // No live signaling status → method falls back to a default public server.
  ctrl.transport = { getSignalingStatus: () => [] };

  appState.myPeerId.set(opts.myPeerId ?? 'owner-peer');
  appState.myAlias.set('Owner');
  return { ctrl, signingKeyPair, ecdhKeyPair };
}

const makeWorkspace = (overrides: Partial<Workspace> = {}): Workspace => ({
  id: 'ws-1',
  name: 'Alpha Team',
  inviteCode: 'ABC123XYZ',
  createdBy: 'owner-peer',
  createdAt: Date.now(),
  members: [
    { peerId: 'owner-peer', alias: 'Owner', publicKey: 'pk-owner', joinedAt: Date.now(), role: 'owner', allowWorkspaceDMs: true },
  ],
  channels: [],
  permissions: {} as Workspace['permissions'],
  bans: [],
  ...overrides,
});

beforeEach(() => {
  appState.myPeerId.set(null);
});

afterEach(() => {
  appState.myPeerId.set(null);
  appState.myAlias.set('');
});

describe('MobileController.generateInviteURL', () => {
  test('returns empty string for an unknown workspace', async () => {
    const { ctrl } = await makeController({ workspace: undefined });
    expect(await ctrl.generateInviteURL('does-not-exist')).toBe('');
  });

  test('returns empty string when there is no local identity', async () => {
    const { ctrl } = await makeController({ workspace: makeWorkspace(), myPeerId: '' });
    appState.myPeerId.set(null);
    expect(await ctrl.generateInviteURL('ws-1')).toBe('');
  });

  test('returns empty string when the user cannot invite members', async () => {
    const { ctrl } = await makeController({ workspace: makeWorkspace(), canInvite: false });
    expect(await ctrl.generateInviteURL('ws-1')).toBe('');
  });

  test('produces a decodable invite carrying workspace + inviter identity', async () => {
    const { ctrl } = await makeController({ workspace: makeWorkspace() });
    const url = await ctrl.generateInviteURL('ws-1');
    expect(url).toContain('/join/ABC123XYZ');

    const decoded = InviteURI.decode(url);
    expect(decoded.inviteCode).toBe('ABC123XYZ');
    expect(decoded.workspaceId).toBe('ws-1');
    expect(decoded.workspaceName).toBe('Alpha Team');
    expect(decoded.peerId).toBe('owner-peer');
    expect(decoded.inviterId).toBe('owner-peer');
    expect(decoded.inviteId).toBeTruthy();
  });

  test('embeds the ECDSA signing key as publicKey and ECDH key as transportPublicKey', async () => {
    const { ctrl } = await makeController({ workspace: makeWorkspace() });
    const url = await ctrl.generateInviteURL('ws-1');
    const decoded = InviteURI.decode(url);

    expect(decoded.publicKey).toBe(ctrl.mySigningPublicKey);
    expect(decoded.transportPublicKey).toBe(ctrl.myPublicKey);
    expect(decoded.publicKey).not.toBe(decoded.transportPublicKey);
  });

  test('signs the invite so the signature verifies against the embedded key', async () => {
    const { ctrl } = await makeController({ workspace: makeWorkspace() });
    const url = await ctrl.generateInviteURL('ws-1');
    const decoded = InviteURI.decode(url);

    expect(decoded.signature).toBeTruthy();
    const valid = await verifyInviteSignature(decoded.publicKey!, decoded);
    expect(valid).toBe(true);
  });

  test('default invite expires in ~7 days; permanent invite has no expiry', async () => {
    const { ctrl } = await makeController({ workspace: makeWorkspace() });

    const temp = InviteURI.decode(await ctrl.generateInviteURL('ws-1'));
    expect(typeof temp.expiresAt).toBe('number');
    const sevenDays = 7 * 24 * 60 * 60 * 1000;
    expect(temp.expiresAt! - Date.now()).toBeGreaterThan(sevenDays - 60_000);
    expect(temp.expiresAt! - Date.now()).toBeLessThanOrEqual(sevenDays + 1_000);

    const permanent = InviteURI.decode(await ctrl.generateInviteURL('ws-1', { permanent: true }));
    expect(permanent.expiresAt).toBeUndefined();
  });

  test('includes up to 3 other workspace members as resilience peers, excluding self', async () => {
    const workspace = makeWorkspace({
      members: [
        { peerId: 'owner-peer', alias: 'Owner', publicKey: 'pk0', joinedAt: 1, role: 'owner', allowWorkspaceDMs: true },
        { peerId: 'peer-1', alias: 'A', publicKey: 'pk1', joinedAt: 2, role: 'member', allowWorkspaceDMs: true },
        { peerId: 'peer-2', alias: 'B', publicKey: 'pk2', joinedAt: 3, role: 'member', allowWorkspaceDMs: true },
        { peerId: 'peer-3', alias: 'C', publicKey: 'pk3', joinedAt: 4, role: 'member', allowWorkspaceDMs: true },
        { peerId: 'peer-4', alias: 'D', publicKey: 'pk4', joinedAt: 5, role: 'member', allowWorkspaceDMs: true },
      ],
    });
    const { ctrl } = await makeController({ workspace });
    const decoded = InviteURI.decode(await ctrl.generateInviteURL('ws-1'));

    expect(decoded.peers).toBeDefined();
    expect(decoded.peers!.length).toBe(3);
    expect(decoded.peers).not.toContain('owner-peer');
  });
});
