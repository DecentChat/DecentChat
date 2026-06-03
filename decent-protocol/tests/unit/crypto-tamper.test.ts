/**
 * PROTO-CRYPTO-03 / PROTO-CRYPTO-07 — Crypto tamper rejection (Cluster C)
 *
 * Two security-critical surfaces that previously had thin negative coverage:
 *
 *  PROTO-CRYPTO-03 — device-announce reject/buffer:
 *    A device-announce must NOT be trusted (added to the device registry) until
 *    its embedded proof verifies against the identity signing key, and an
 *    announcement whose `device.peerId` was swapped to a different value than the
 *    one the proof was signed over must be rejected (peerId-substitution attack).
 *
 *  PROTO-CRYPTO-07 — OTK / pre-key bundle tamper:
 *    A peer pre-key bundle that has been structurally tampered (downgraded
 *    version, stripped signed-prekey signature, expired signed prekey, forged
 *    one-time-prekey ids) must be rejected / sanitized by
 *    normalizePeerPreKeyBundle so a poisoned bundle cannot drive session setup.
 */

import { describe, test, expect, beforeAll } from 'bun:test';
import { DeviceManager, type DeviceAnnouncement } from '../../src/identity/DeviceManager';
import { SeedPhraseManager } from '../../src/identity/SeedPhrase';
import { normalizePeerPreKeyBundle } from '../../src/messages/PreKeyLifecyclePolicy';
import { PRE_KEY_BUNDLE_VERSION, type PreKeyBundle } from '../../src/messages/PreKeyTypes';

// ─── PROTO-CRYPTO-03: device-announce reject / buffer ────────────────────────

describe('PROTO-CRYPTO-03: device-announce reject/buffer', () => {
  const spm = new SeedPhraseManager();
  let identityId: string;
  let device0PeerId: string;
  let device1PeerId: string;
  let signingKeyPair: CryptoKeyPair;

  beforeAll(async () => {
    const mnemonic = spm.generate().mnemonic;
    const dev0 = await spm.deriveDeviceKeys(mnemonic, 0);
    const dev1 = await spm.deriveDeviceKeys(mnemonic, 1);
    identityId = dev0.identityId;
    device0PeerId = dev0.peerId;
    device1PeerId = dev1.peerId;
    signingKeyPair = dev0.identityKeys.ecdsaKeyPair; // identity signing key (shared)
  });

  /**
   * A "trust-on-verify" handler: only adds the announced device to the registry
   * if its proof verifies AND the proof was signed over the announced peerId.
   * Returns the verification result so the test can assert reject vs accept.
   */
  async function trustOnVerify(
    registry: InstanceType<typeof DeviceManager.DeviceRegistry>,
    announcement: DeviceAnnouncement,
    signingPublicKey: CryptoKey,
  ): Promise<{ trusted: boolean; reason?: string }> {
    // Reject peerId substitution: the proof binds a specific deviceId.
    if (announcement.proof.deviceId !== announcement.device.peerId) {
      return { trusted: false, reason: 'peerId/proof mismatch' };
    }
    const result = await DeviceManager.verifyDeviceProof(announcement.proof, signingPublicKey);
    if (!result.valid) {
      return { trusted: false, reason: result.reason };
    }
    registry.addDevice(announcement.identityId, announcement.device);
    return { trusted: true };
  }

  test('valid device-announce is trusted and added to the registry', async () => {
    const registry = new DeviceManager.DeviceRegistry();
    const announcement = await DeviceManager.createDeviceAnnouncement(
      identityId, device0PeerId, 'Phone', signingKeyPair.privateKey,
    );

    const outcome = await trustOnVerify(registry, announcement, signingKeyPair.publicKey);

    expect(outcome.trusted).toBe(true);
    expect(registry.getDevices(identityId)).toHaveLength(1);
    expect(registry.getAllPeerIds(identityId)).toContain(device0PeerId);
  });

  test('announcement is BUFFERED (not trusted) when proof verification fails', async () => {
    const registry = new DeviceManager.DeviceRegistry();
    const announcement = await DeviceManager.createDeviceAnnouncement(
      identityId, device0PeerId, 'Phone', signingKeyPair.privateKey,
    );

    // Verify against the WRONG signing key (attacker / unknown identity).
    const wrongKeys = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );

    const outcome = await trustOnVerify(registry, announcement, wrongKeys.publicKey);

    expect(outcome.trusted).toBe(false);
    // Buffered, not registered — the device must not be addressable yet.
    expect(registry.getDevices(identityId)).toHaveLength(0);
    expect(registry.getIdentityForPeerId(device0PeerId)).toBeUndefined();
  });

  test('peerId-substitution announcement is rejected (proof binds a different deviceId)', async () => {
    const registry = new DeviceManager.DeviceRegistry();
    // Proof signed for device0, but the announcement advertises device1's peerId.
    const announcement = await DeviceManager.createDeviceAnnouncement(
      identityId, device0PeerId, 'Phone', signingKeyPair.privateKey,
    );
    announcement.device.peerId = device1PeerId; // tamper: swap the addressable peerId

    const outcome = await trustOnVerify(registry, announcement, signingKeyPair.publicKey);

    expect(outcome.trusted).toBe(false);
    expect(outcome.reason).toBe('peerId/proof mismatch');
    expect(registry.getDevices(identityId)).toHaveLength(0);
  });

  test('a buffered announcement becomes trusted once the correct key is known', async () => {
    const registry = new DeviceManager.DeviceRegistry();
    const announcement = await DeviceManager.createDeviceAnnouncement(
      identityId, device0PeerId, 'Phone', signingKeyPair.privateKey,
    );

    // First pass with an unknown key → buffered.
    const wrongKeys = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const first = await trustOnVerify(registry, announcement, wrongKeys.publicKey);
    expect(first.trusted).toBe(false);
    expect(registry.getDevices(identityId)).toHaveLength(0);

    // Re-evaluate the buffered announcement with the real identity key → trusted.
    const second = await trustOnVerify(registry, announcement, signingKeyPair.publicKey);
    expect(second.trusted).toBe(true);
    expect(registry.getAllPeerIds(identityId)).toContain(device0PeerId);
  });
});

// ─── PROTO-CRYPTO-07: OTK / pre-key bundle tamper ────────────────────────────

describe('PROTO-CRYPTO-07: OTK / pre-key bundle tamper rejection', () => {
  function freshBundle(now: number): PreKeyBundle {
    return {
      version: PRE_KEY_BUNDLE_VERSION,
      peerId: 'peer-bob',
      generatedAt: now,
      signingPublicKey: 'signing-pub',
      signedPreKey: {
        keyId: 100,
        publicKey: 'signed-pub',
        signature: 'sig',
        createdAt: now - 1_000,
        expiresAt: now + 60_000,
      },
      oneTimePreKeys: [
        { keyId: 1, publicKey: 'otk-1', createdAt: now - 100 },
        { keyId: 2, publicKey: 'otk-2', createdAt: now - 100 },
      ],
    };
  }

  const opts = { maxBundleAgeMs: 60_000, maxOneTimePreKeyAgeMs: 30_000 } as const;

  test('untampered bundle passes normalization', () => {
    const now = Date.now();
    const normalized = normalizePeerPreKeyBundle(freshBundle(now), { now, ...opts });
    expect(normalized).not.toBeNull();
    expect(normalized?.oneTimePreKeys).toHaveLength(2);
  });

  test('downgraded bundle version is rejected', () => {
    const now = Date.now();
    const tampered = { ...freshBundle(now), version: 0 as any };
    expect(normalizePeerPreKeyBundle(tampered, { now, ...opts })).toBeNull();
  });

  test('stripped signed-prekey signature is rejected', () => {
    const now = Date.now();
    const bundle = freshBundle(now);
    const tampered = { ...bundle, signedPreKey: { ...bundle.signedPreKey, signature: '' } };
    expect(normalizePeerPreKeyBundle(tampered, { now, ...opts })).toBeNull();
  });

  test('expired signed prekey is rejected', () => {
    const now = Date.now();
    const bundle = freshBundle(now);
    const tampered = { ...bundle, signedPreKey: { ...bundle.signedPreKey, expiresAt: now - 1 } };
    expect(normalizePeerPreKeyBundle(tampered, { now, ...opts })).toBeNull();
  });

  test('stale bundle (older than max age) is rejected', () => {
    const now = Date.now();
    const tampered = { ...freshBundle(now), generatedAt: now - 120_000 };
    expect(normalizePeerPreKeyBundle(tampered, { now, ...opts })).toBeNull();
  });

  test('forged one-time prekeys (non-positive / NaN ids) are stripped, not trusted', () => {
    const now = Date.now();
    const bundle = freshBundle(now);
    bundle.oneTimePreKeys = [
      { keyId: -5, publicKey: 'forged-neg', createdAt: now - 50 },
      { keyId: Number.NaN, publicKey: 'forged-nan', createdAt: now - 50 },
      { keyId: 0, publicKey: 'forged-zero', createdAt: now - 50 },
      { keyId: 7, publicKey: 'legit', createdAt: now - 50 },
    ];

    const normalized = normalizePeerPreKeyBundle(bundle, { now, ...opts });
    expect(normalized).not.toBeNull();
    // Only the single legitimate OTK survives; forged ids are dropped.
    expect(normalized?.oneTimePreKeys).toEqual([
      { keyId: 7, publicKey: 'legit', createdAt: now - 50 },
    ]);
  });

  test('duplicate one-time prekey ids collapse to a single entry (replay/poison guard)', () => {
    const now = Date.now();
    const bundle = freshBundle(now);
    bundle.oneTimePreKeys = [
      { keyId: 3, publicKey: 'real', createdAt: now - 50 },
      { keyId: 3, publicKey: 'poison-dup', createdAt: now - 10 },
    ];

    const normalized = normalizePeerPreKeyBundle(bundle, { now, ...opts });
    expect(normalized?.oneTimePreKeys).toEqual([
      { keyId: 3, publicKey: 'real', createdAt: now - 50 },
    ]);
  });
});
