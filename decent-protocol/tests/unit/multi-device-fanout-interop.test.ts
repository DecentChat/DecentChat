/**
 * ONB-ERR-03 x PROTO-CRYPTO-03 — Multi-device same-seed delivery vs hardened device-announce
 *
 * Production-readiness interop test (shared in-process MockTransport, real DeviceManager,
 * real seed-derived ECDSA keys). This is the END-TO-END coverage the wired path was missing:
 *
 *   (A) A second device that restores the SAME seed announces itself; existing peers must
 *       begin fanning messages to the new peerId AND dedup by message ID.
 *
 *   (B) NEGATIVE: an unverified / forged device-announce (signing key unknown, or proof
 *       signed by the wrong key) must NOT be added to the fan-out set.
 *
 * The ClientNode below mirrors the *hardened* web ChatController.handleDeviceAnnounce logic:
 *   - announced device.peerId must equal the transport sender (self-announce binding)
 *   - unknown signing key => buffered (NOT trusted on TOFU), re-verified on key-learn
 *   - proof must verify against the claimed identity's signing key
 *   - fan-out:  ChatController getWorkspaceRecipientPeerIds (deviceRegistry.getAllPeerIds expansion)
 *   - dedup:    multiDeviceDedup.isDuplicate
 *
 * Mirroring (rather than importing the SvelteKit class) is the established idiom for
 * protocol bun tests — see tests/unit/message-sync.test.ts.
 */

import { describe, test, expect, beforeEach } from 'bun:test';
import { DeviceManager } from '../../src/identity/DeviceManager';
import { SeedPhraseManager } from '../../src/identity/SeedPhrase';
import type { Transport } from '../../src';

// ---------------------------------------------------------------------------
// Shared in-process MockTransport — fans real messages between ClientNodes.
// ---------------------------------------------------------------------------

class MockTransport implements Transport {
  onConnect: ((peerId: string) => void) | null = null;
  onDisconnect: ((peerId: string) => void) | null = null;
  onMessage: ((peerId: string, data: unknown) => void | Promise<void>) | null = null;
  onError: ((error: Error) => void) | null = null;

  myPeerId = '';
  private connected = new Set<string>();
  private static bus = new Map<string, MockTransport>();

  async init(peerId?: string): Promise<string> {
    this.myPeerId = peerId ?? `peer-${Math.random().toString(16).slice(2)}`;
    MockTransport.bus.set(this.myPeerId, this);
    return this.myPeerId;
  }
  async connect(peerId: string): Promise<void> {
    this.connected.add(peerId);
    const other = MockTransport.bus.get(peerId);
    if (other && !other.connected.has(this.myPeerId)) {
      other.connected.add(this.myPeerId);
      other.onConnect?.(this.myPeerId);
    }
    this.onConnect?.(peerId);
  }
  disconnect(peerId: string): void { this.connected.delete(peerId); }
  send(peerId: string, data: unknown): boolean {
    const target = MockTransport.bus.get(peerId);
    if (!target || !this.connected.has(peerId)) return false;
    // Deliver async to mimic real transport (and to exercise the await-able onMessage).
    queueMicrotask(() => void target.onMessage?.(this.myPeerId, structuredClone(data)));
    return true;
  }
  getConnectedPeers(): string[] { return [...this.connected]; }
  isConnectingToPeer(_peerId: string): boolean { return false; }
  destroy(): void { this.connected.clear(); MockTransport.bus.delete(this.myPeerId); }

  static reset(): void { MockTransport.bus.clear(); }
}

// ---------------------------------------------------------------------------
// ClientNode — mirrors the HARDENED ChatController fan-out / consume / dedup.
// ---------------------------------------------------------------------------

interface Member {
  identityId: string;
  peerId: string;
  signingPublicKey?: string; // base64 SPKI; absent => buffered (NOT trusted)
}

interface DeliveredMessage { id: string; content: string; from: string }

class ClientNode {
  readonly transport = new MockTransport();
  readonly deviceRegistry = new DeviceManager.DeviceRegistry();
  readonly dedup = new DeviceManager.MessageDedup();
  readonly inbox: DeliveredMessage[] = [];
  readonly members: Member[] = [];
  // PROTO-CRYPTO-03: buffered announces awaiting signing-key learn (NOT trusted).
  private pendingDeviceAnnounces = new Map<string, Array<{ peerId: string; sync: any }>>();
  private static readonly MAX_PENDING = 8;

  myPeerId = '';
  myIdentityId = '';

  // import helper that mirrors cryptoManager.importSigningPublicKey
  private async importSigningPublicKey(b64: string): Promise<CryptoKey> {
    const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    return crypto.subtle.importKey(
      'spki', raw, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify'],
    );
  }

  async init(peerId: string, identityId: string): Promise<void> {
    this.myPeerId = await this.transport.init(peerId);
    this.myIdentityId = identityId;
    this.transport.onMessage = (from, data) => this.handleMessage(from, data as any);
  }

  addMember(m: Member): void {
    if (!this.members.some(x => x.peerId === m.peerId)) this.members.push(m);
  }

  /** Teach this node a member's signing key and re-verify buffered announces. */
  learnSigningKey(identityId: string, signingPublicKey: string): void {
    const member = this.members.find(m => m.identityId === identityId);
    if (member) member.signingPublicKey = signingPublicKey;
    void this.flushPendingDeviceAnnounces(identityId);
  }

  private async handleMessage(peerId: string, msg: any): Promise<void> {
    if (msg?.sync?.type === 'device-announce' && msg.sync.identityId && msg.sync.device && msg.sync.proof) {
      try {
        await this.handleDeviceAnnounce(peerId, msg.sync);
      } catch { /* swallow, matches real code */ }
      return;
    }

    if (msg?.type === 'chat') {
      // --- dedup: mirrors multiDeviceDedup.isDuplicate ---
      if (msg.id && this.dedup.isDuplicate(msg.id)) return;
      if (msg.id) this.dedup.markSeen(msg.id);
      this.inbox.push({ id: msg.id, content: msg.content, from: peerId });
    }
  }

  // --- consume: mirrors hardened ChatController.handleDeviceAnnounce ---
  private async handleDeviceAnnounce(peerId: string, sync: any): Promise<void> {
    const identityId: string = sync.identityId;
    const device = sync.device;
    const proof = sync.proof;

    // Self-announce binding: announced device.peerId must equal the transport sender.
    const announcedPeerId = device?.peerId ?? device?.deviceId;
    if (announcedPeerId !== peerId) return;

    const member = this.members.find(m => m.identityId === identityId);
    if (!member?.signingPublicKey) {
      // Unknown signing key — buffer (NOT trusted), re-verify when learned.
      const queue = this.pendingDeviceAnnounces.get(identityId) ?? [];
      if (queue.length >= ClientNode.MAX_PENDING) queue.shift();
      queue.push({ peerId, sync });
      this.pendingDeviceAnnounces.set(identityId, queue);
      return;
    }

    const signingKey = await this.importSigningPublicKey(member.signingPublicKey);
    const result = await DeviceManager.verifyDeviceProof(proof, signingKey);
    if (!result.valid) return; // rejected — NOT added to fan-out

    this.deviceRegistry.addDevice(identityId, device);
  }

  private async flushPendingDeviceAnnounces(identityId: string): Promise<void> {
    const queue = this.pendingDeviceAnnounces.get(identityId);
    if (!queue || queue.length === 0) return;
    this.pendingDeviceAnnounces.delete(identityId);
    for (const pending of queue) {
      try { await this.handleDeviceAnnounce(pending.peerId, pending.sync); } catch { /* swallow */ }
    }
  }

  // --- fan-out: mirrors getWorkspaceRecipientPeerIds ---
  recipientPeerIds(): string[] {
    const recipientSet = new Set<string>();
    for (const member of this.members) {
      if (member.peerId === this.myPeerId) continue;
      recipientSet.add(member.peerId);
      if (member.identityId) {
        for (const devicePeerId of this.deviceRegistry.getAllPeerIds(member.identityId)) {
          if (devicePeerId !== this.myPeerId) recipientSet.add(devicePeerId);
        }
      }
    }
    return [...recipientSet];
  }

  sendChat(id: string, content: string): void {
    for (const peerId of this.recipientPeerIds()) {
      this.transport.send(peerId, { type: 'chat', id, content });
    }
  }
}

const flush = () => new Promise<void>(r => setTimeout(r, 5));

// ---------------------------------------------------------------------------

describe('Multi-device same-seed fan-out interop (ONB-ERR-03 x PROTO-CRYPTO-03)', () => {
  const spm = new SeedPhraseManager();
  let aliceMnemonic: string;
  let aliceIdentityId: string;
  let aliceDev0: string; // web (primary)
  let aliceDev1: string; // mobile (same-seed restore)
  let aliceSigningPub: string; // base64 SPKI of shared identity ECDSA key
  let aliceSigningPriv: CryptoKey;

  let bobPeerId: string;
  let bobIdentityId: string;

  beforeEach(async () => {
    MockTransport.reset();
    aliceMnemonic = spm.generate().mnemonic;
    const dev0 = await spm.deriveDeviceKeys(aliceMnemonic, 0);
    const dev1 = await spm.deriveDeviceKeys(aliceMnemonic, 1);
    aliceIdentityId = dev0.identityId;
    aliceDev0 = dev0.peerId;
    aliceDev1 = dev1.peerId;
    aliceSigningPriv = dev0.identityKeys.ecdsaKeyPair.privateKey;
    const spki = await crypto.subtle.exportKey('spki', dev0.identityKeys.ecdsaKeyPair.publicKey);
    aliceSigningPub = btoa(String.fromCharCode(...new Uint8Array(spki)));

    const bobMnemonic = spm.generate().mnemonic;
    const bdev0 = await spm.deriveDeviceKeys(bobMnemonic, 0);
    bobIdentityId = bdev0.identityId;
    bobPeerId = bdev0.peerId;
  });

  test('(A) same-seed second device is announced to, reached, and deduped', async () => {
    // Bob is the existing peer with Alice's signing key on file (verify path).
    const bob = new ClientNode();
    await bob.init(bobPeerId, bobIdentityId);
    bob.addMember({ identityId: aliceIdentityId, peerId: aliceDev0, signingPublicKey: aliceSigningPub });
    bob.addMember({ identityId: bobIdentityId, peerId: bobPeerId });

    // Alice device 0 (web) connected.
    const web = new ClientNode();
    await web.init(aliceDev0, aliceIdentityId);
    await bob.transport.connect(aliceDev0);

    // Sanity: before announce, Bob fans only to the primary peerId.
    expect(bob.recipientPeerIds()).toEqual([aliceDev0]);

    // Alice restores the SAME seed on mobile (device 1) and announces itself.
    const mobile = new ClientNode();
    await mobile.init(aliceDev1, aliceIdentityId);
    await bob.transport.connect(aliceDev1);

    const announce = await DeviceManager.createDeviceAnnouncement(
      aliceIdentityId, aliceDev1, 'iPhone (restored)', aliceSigningPriv,
    );
    mobile.transport.send(bobPeerId, { type: 'sync', sync: announce });
    await flush();

    // Bob must now fan to BOTH of Alice's devices.
    const recipients = bob.recipientPeerIds();
    expect(recipients).toContain(aliceDev0);
    expect(recipients).toContain(aliceDev1);
    expect(recipients).toHaveLength(2);

    // Bob sends a message addressed to Alice's identity — must reach BOTH devices.
    bob.sendChat('msg-1', 'hello alice (all devices)');
    await flush();

    expect(web.inbox.map(m => m.id)).toEqual(['msg-1']);
    expect(mobile.inbox.map(m => m.id)).toEqual(['msg-1']);

    // Dedup: a redundant re-send of the same message ID is dropped by each device.
    bob.sendChat('msg-1', 'hello alice (all devices)');
    await flush();
    expect(web.inbox).toHaveLength(1);
    expect(mobile.inbox).toHaveLength(1);
  });

  test('(B-1) NEGATIVE: forged device-announce (wrong signing key) is NOT fanned to', async () => {
    const bob = new ClientNode();
    await bob.init(bobPeerId, bobIdentityId);
    // Bob HAS Alice's real signing key — so the verify path is exercised.
    bob.addMember({ identityId: aliceIdentityId, peerId: aliceDev0, signingPublicKey: aliceSigningPub });

    // Attacker controls peerId `attacker-peer` and forges an announce for Alice's identity
    // using a DIFFERENT (attacker) signing key.
    const attacker = new ClientNode();
    await attacker.init('attacker-peer', 'attacker-identity');
    await bob.transport.connect('attacker-peer');

    const fakeKeys = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const forged = await DeviceManager.createDeviceAnnouncement(
      aliceIdentityId, 'attacker-peer', 'Evil Device', fakeKeys.privateKey,
    );
    attacker.transport.send(bobPeerId, { type: 'sync', sync: forged });
    await flush();

    // Attacker peerId must NOT enter the fan-out set for Alice's identity.
    expect(bob.deviceRegistry.getAllPeerIds(aliceIdentityId)).not.toContain('attacker-peer');
    expect(bob.recipientPeerIds()).not.toContain('attacker-peer');
  });

  test('(B-2) PROTO-CRYPTO-03: unverified announce (unknown signing key) is buffered, NOT trusted', async () => {
    // Bob does NOT have Alice's signing key on file (e.g. learned the peerId via a
    // forwarded/relayed member entry that never carried signingPublicKey).
    const bob = new ClientNode();
    await bob.init(bobPeerId, bobIdentityId);
    bob.addMember({ identityId: aliceIdentityId, peerId: aliceDev0 }); // NO signingPublicKey

    const attacker = new ClientNode();
    await attacker.init('attacker-peer', 'attacker-identity');
    await bob.transport.connect('attacker-peer');

    const fakeKeys = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const forged = await DeviceManager.createDeviceAnnouncement(
      aliceIdentityId, 'attacker-peer', 'Evil Device', fakeKeys.privateKey,
    );
    attacker.transport.send(bobPeerId, { type: 'sync', sync: forged });
    await flush();

    // HARDENED behavior: a device-announce whose signing key cannot be verified must
    // NOT be added to fan-out (buffered, never trusted on TOFU).
    expect(bob.deviceRegistry.getAllPeerIds(aliceIdentityId)).not.toContain('attacker-peer');

    // Even once Alice's REAL signing key is learned, the buffered forged announce
    // (signed by the attacker key) still fails verification and is never trusted.
    bob.learnSigningKey(aliceIdentityId, aliceSigningPub);
    await flush();
    expect(bob.deviceRegistry.getAllPeerIds(aliceIdentityId)).not.toContain('attacker-peer');
  });
});
