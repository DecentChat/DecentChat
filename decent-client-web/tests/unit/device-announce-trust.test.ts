import { describe, expect, mock, test } from 'bun:test';
import { CryptoManager, DeviceManager } from '@decentchat/protocol';
import { ChatController } from '../../src/app/ChatController';

/**
 * PROTO-CRYPTO-03 — device-announce trust hardening.
 *
 * The old handler accepted a device-announce on a trust-on-first-use basis
 * whenever the claimed identity's signing key was unknown, letting an attacker
 * announce device={peerId:<attacker>} for any not-yet-known identity and become
 * a message-delivery target. These tests lock in the hardened behavior:
 *  - unknown signing key => buffered, NOT trusted (then verified when learned)
 *  - acceptance bound to the transport sender's identity
 *  - a valid, sender-bound proof is accepted
 */

interface HarnessMember {
  peerId: string;
  identityId?: string;
  signingPublicKey?: string;
  devices?: any[];
}

function makeDeviceController(members: HarnessMember[] = []): any {
  const ctrl = Object.create(ChatController.prototype) as any;

  const realDeviceRegistry = new DeviceManager.DeviceRegistry();
  ctrl.deviceRegistry = realDeviceRegistry;
  ctrl.pendingDeviceAnnounces = new Map();

  ctrl.cryptoManager = new CryptoManager();
  ctrl.transport = { send: mock(() => true) };

  const workspace = { id: 'ws-1', members };
  ctrl.workspaceManager = {
    getWorkspace: mock((id: string) => (id === 'ws-1' ? workspace : null)),
  };
  ctrl.persistWorkspace = mock(async () => {});

  return ctrl;
}

async function makeIdentity(peerId: string) {
  const crypto = new CryptoManager();
  const signing = await crypto.generateSigningKeyPair();
  const identityId = `id-${peerId}`;
  const signingPublicKey = await crypto.exportPublicKey(signing.publicKey);
  return { crypto, signing, identityId, signingPublicKey, peerId };
}

describe('device-announce trust hardening (PROTO-CRYPTO-03)', () => {
  test('unknown signing key => buffered (NOT trusted as a delivery target)', async () => {
    const ctrl = makeDeviceController([]); // no members => no signing key known
    const id = await makeIdentity('attacker-peer');
    const announcement = await DeviceManager.createDeviceAnnouncement(
      id.identityId,
      id.peerId,
      'Attacker Device',
      id.signing.privateKey,
    );

    await ctrl.handleDeviceAnnounce('attacker-peer', announcement, 'ws-1');

    // Must NOT have become a delivery target.
    expect(ctrl.deviceRegistry.getAllPeerIds(id.identityId)).toEqual([]);
    // Buffered for later verification, not silently accepted.
    expect(ctrl.pendingDeviceAnnounces.has(id.identityId)).toBe(true);
    // No ack sent for an unverified announce.
    expect(ctrl.transport.send).not.toHaveBeenCalled();
  });

  test('buffered announce is verified once the signing key is learned', async () => {
    const id = await makeIdentity('bob-device');
    // Member exists but signing key is not known yet.
    const member: HarnessMember = { peerId: 'bob-device', identityId: id.identityId };
    const ctrl = makeDeviceController([member]);

    const announcement = await DeviceManager.createDeviceAnnouncement(
      id.identityId,
      id.peerId,
      'Bob Phone',
      id.signing.privateKey,
    );
    await ctrl.handleDeviceAnnounce('bob-device', announcement, 'ws-1');
    expect(ctrl.deviceRegistry.getAllPeerIds(id.identityId)).toEqual([]);
    expect(ctrl.pendingDeviceAnnounces.has(id.identityId)).toBe(true);

    // Signing key is learned (e.g. via verified workspace-state sync).
    member.signingPublicKey = id.signingPublicKey;
    await ctrl.flushPendingDeviceAnnounces(id.identityId);

    // Now the proof verifies => device becomes a delivery target.
    expect(ctrl.deviceRegistry.getAllPeerIds(id.identityId)).toEqual(['bob-device']);
    expect(ctrl.pendingDeviceAnnounces.has(id.identityId)).toBe(false);
  });

  test('rejects announce when announced device.peerId != transport sender', async () => {
    const id = await makeIdentity('victim-device');
    const member: HarnessMember = {
      peerId: 'victim-device',
      identityId: id.identityId,
      signingPublicKey: id.signingPublicKey,
    };
    const ctrl = makeDeviceController([member]);

    // Attacker forwards a (valid-proof) announce but from their own transport peer.
    const announcement = await DeviceManager.createDeviceAnnouncement(
      id.identityId,
      'victim-device',
      'Victim Device',
      id.signing.privateKey,
    );
    await ctrl.handleDeviceAnnounce('mallory-peer', announcement, 'ws-1');

    expect(ctrl.deviceRegistry.getAllPeerIds(id.identityId)).toEqual([]);
    expect(ctrl.pendingDeviceAnnounces.has(id.identityId)).toBe(false);
    expect(ctrl.transport.send).not.toHaveBeenCalled();
  });

  test('rejects forged proof signed by a different (attacker) key', async () => {
    const victim = await makeIdentity('victim-device');
    const attacker = await makeIdentity('victim-device'); // same peer claim, wrong key
    const member: HarnessMember = {
      peerId: 'victim-device',
      identityId: victim.identityId,
      signingPublicKey: victim.signingPublicKey, // real victim key is registered
    };
    const ctrl = makeDeviceController([member]);

    // Proof is signed by the attacker's key but claims the victim's identity.
    const forged = await DeviceManager.createDeviceAnnouncement(
      victim.identityId,
      'victim-device',
      'Forged Device',
      attacker.signing.privateKey,
    );
    await ctrl.handleDeviceAnnounce('victim-device', forged, 'ws-1');

    expect(ctrl.deviceRegistry.getAllPeerIds(victim.identityId)).toEqual([]);
    expect(ctrl.transport.send).not.toHaveBeenCalled();
  });

  test('accepts a valid, sender-bound, correctly-signed announce', async () => {
    const id = await makeIdentity('carol-device');
    const member: HarnessMember = {
      peerId: 'carol-device',
      identityId: id.identityId,
      signingPublicKey: id.signingPublicKey,
    };
    const ctrl = makeDeviceController([member]);

    const announcement = await DeviceManager.createDeviceAnnouncement(
      id.identityId,
      id.peerId,
      'Carol Laptop',
      id.signing.privateKey,
    );
    await ctrl.handleDeviceAnnounce('carol-device', announcement, 'ws-1');

    expect(ctrl.deviceRegistry.getAllPeerIds(id.identityId)).toEqual(['carol-device']);
    expect(member.devices?.some((d) => d.deviceId === 'carol-device')).toBe(true);
    // Ack is sent back to the announcing peer.
    expect(ctrl.transport.send).toHaveBeenCalledTimes(1);
    const [ackPeer, ackMsg] = (ctrl.transport.send as any).mock.calls[0];
    expect(ackPeer).toBe('carol-device');
    expect(ackMsg.sync.type).toBe('device-ack');
  });
});
