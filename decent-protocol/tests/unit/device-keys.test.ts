/**
 * Task 9: Device Key Derivation Tests
 *
 * Verifies: same seed → same identityId regardless of device index,
 * different device indices → different peerIds.
 */
import { describe, test, expect } from 'bun:test';
import { SeedPhraseManager } from '../../src/identity/SeedPhrase';

describe('Device Key Derivation', () => {
  const spm = new SeedPhraseManager();

  // Generate a mnemonic once for all tests
  const getMnemonic = (() => {
    let cached: string | null = null;
    return () => {
      if (!cached) {
        cached = spm.generate().mnemonic;
      }
      return cached;
    };
  })();

  describe('deriveIdentityId', () => {
    test('returns a 16-char hex string', async () => {
      const mnemonic = getMnemonic();
      const identityId = await spm.deriveIdentityId(mnemonic);
      expect(identityId).toMatch(/^[0-9a-f]{16}$/);
    });

    test('same seed always produces the same identityId', async () => {
      const mnemonic = getMnemonic();
      const id1 = await spm.deriveIdentityId(mnemonic);
      const id2 = await spm.deriveIdentityId(mnemonic);
      expect(id1).toBe(id2);
    });

    test('different seeds produce different identityIds', async () => {
      const m1 = getMnemonic();
      const m2 = spm.generate().mnemonic;
      const id1 = await spm.deriveIdentityId(m1);
      const id2 = await spm.deriveIdentityId(m2);
      expect(id1).not.toBe(id2);
    });

    test('identityId is the same regardless of device index', async () => {
      const mnemonic = getMnemonic();
      const identityId = await spm.deriveIdentityId(mnemonic);
      // deriveDevicePeerId at different indices should NOT affect identityId
      const peerId0 = await spm.deriveDevicePeerId(mnemonic, 0);
      const peerId1 = await spm.deriveDevicePeerId(mnemonic, 1);
      // peerId changes, identityId stays the same
      expect(peerId0).not.toBe(peerId1);
      // identityId doesn't change
      const identityIdAgain = await spm.deriveIdentityId(mnemonic);
      expect(identityIdAgain).toBe(identityId);
    });
  });

  describe('deriveDevicePeerId', () => {
    test('returns an 18-char hex string', async () => {
      const mnemonic = getMnemonic();
      const peerId = await spm.deriveDevicePeerId(mnemonic, 0);
      expect(peerId).toMatch(/^[0-9a-f]{18}$/);
    });

    test('same seed + same device index → same peerId', async () => {
      const mnemonic = getMnemonic();
      const p1 = await spm.deriveDevicePeerId(mnemonic, 0);
      const p2 = await spm.deriveDevicePeerId(mnemonic, 0);
      expect(p1).toBe(p2);
    });

    test('same seed + different device indices → different peerIds', async () => {
      const mnemonic = getMnemonic();
      const p0 = await spm.deriveDevicePeerId(mnemonic, 0);
      const p1 = await spm.deriveDevicePeerId(mnemonic, 1);
      const p2 = await spm.deriveDevicePeerId(mnemonic, 2);
      expect(p0).not.toBe(p1);
      expect(p0).not.toBe(p2);
      expect(p1).not.toBe(p2);
    });

    test('different seeds + same index → different peerIds', async () => {
      const m1 = getMnemonic();
      const m2 = spm.generate().mnemonic;
      const p1 = await spm.deriveDevicePeerId(m1, 0);
      const p2 = await spm.deriveDevicePeerId(m2, 0);
      expect(p1).not.toBe(p2);
    });

    test('rejects negative device index', async () => {
      const mnemonic = getMnemonic();
      await expect(spm.deriveDevicePeerId(mnemonic, -1)).rejects.toThrow();
    });

    test('rejects non-integer device index', async () => {
      const mnemonic = getMnemonic();
      await expect(spm.deriveDevicePeerId(mnemonic, 1.5)).rejects.toThrow();
    });
  });

  // === Cross-path derivation invariant (PROTO-CRYPTO-06 / PROTO-CRYPTO-01) ===
  //
  // DecentChat has TWO seed->identity derivation systems that historically grew
  // up in separate, isolated test suites (seed-phrase.test.ts and this file),
  // which is exactly how a cross-client divergence can ship green:
  //
  //   * LEGACY path  - deriveKeys()/derivePeerId()/deriveAll():
  //       mnemonic -> PBKDF2(mnemonic) -> HKDF("mesh-ecdh-key-v1") -> ECDH key.
  //       No longer any client's identity — retained for backward-compat / reading
  //       legacy data only. (decent-hermes was reconciled onto the HD path below.)
  //   * HD path      - deriveDeviceKeys()/deriveDevicePeerId()/deriveIdentityId():
  //       mnemonic -> entropy -> PBKDF2(entropy) -> HMAC-SHA512 tree -> ECDH key.
  //       Used by decent-client-web, decent-client-mobile, AND decent-hermes.
  //
  // This block PINS canonical peerId/identityId for a fixed seed across BOTH
  // systems so neither can silently change.
  //
  // CANONICAL DECISION (Cluster A): the HD path (deriveDeviceKeys) is canonical,
  // because all clients use it. RECONCILED (PROTO-CRYPTO-01): decent-hermes now
  // derives its identity via deriveDeviceKeys(seed, 0) too (see DecentChatNodePeer),
  // so the same seed yields the same peerId/keys everywhere. The LEGACY values
  // below are pinned only as a regression guard on the still-exported legacy
  // functions — they are no longer any client's identity.
  describe('cross-path derivation invariant (fixed seed)', () => {
    // Fixed seed - also a DEP-003 peerId vector in seed-phrase.test.ts.
    const SEED =
      'attitude modify quote style debate search blouse crumble explain silly memory wheat';

    // Canonical HD-path values (web/mobile) for SEED at device index 0.
    const CANON_HD_PEER_ID = '0dbe80f3265fe5e440';
    const CANON_HD_IDENTITY_ID = '794d2f892d7c753a';

    // Canonical LEGACY-path values (Hermes) for SEED - pinned to expose the
    // divergence. These match DEP-003 derivePeerId vector + deriveKeys ECDH id.
    const CANON_LEGACY_PEER_ID = '698c9749f0552f151f';
    const CANON_LEGACY_IDENTITY_ID = '6298584b2dab1794';

    test('HD path self-consistency: deriveDevicePeerId(seed,0) === deriveDeviceKeys(seed,0).peerId', async () => {
      const a = await spm.deriveDevicePeerId(SEED, 0);
      const b = (await spm.deriveDeviceKeys(SEED, 0)).peerId;
      expect(a).toBe(b);
    });

    test('HD path: deriveIdentityId(seed) === deriveDeviceKeys(seed,0).identityId', async () => {
      const a = await spm.deriveIdentityId(SEED);
      const b = (await spm.deriveDeviceKeys(SEED, 0)).identityId;
      expect(a).toBe(b);
    });

    test('canonical HD peerId/identityId are pinned for the fixed seed', async () => {
      const { peerId, identityId } = await spm.deriveDeviceKeys(SEED, 0);
      expect(peerId).toBe(CANON_HD_PEER_ID);
      expect(identityId).toBe(CANON_HD_IDENTITY_ID);
    });

    test('LEGACY path self-consistency: derivePeerId(seed) === deriveAll(seed).peerId', async () => {
      const a = await spm.derivePeerId(SEED);
      const b = (await spm.deriveAll(SEED)).peerId;
      expect(a).toBe(b);
    });

    test('canonical LEGACY peerId/identityId are pinned for the fixed seed', async () => {
      const peerId = await spm.derivePeerId(SEED);
      expect(peerId).toBe(CANON_LEGACY_PEER_ID);

      // identityId from the legacy deriveKeys() ECDH key (Hermes/legacy clients).
      const { keys } = await spm.deriveAll(SEED);
      const spki = await crypto.subtle.exportKey('spki', keys.ecdhKeyPair.publicKey);
      const base64 = btoa(String.fromCharCode(...new Uint8Array(spki)));
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(base64));
      const legacyIdentityId = Array.from(new Uint8Array(hash).slice(0, 8))
        .map(b => b.toString(16).padStart(2, '0'))
        .join('');
      expect(legacyIdentityId).toBe(CANON_LEGACY_IDENTITY_ID);
    });

    // KNOWN DIVERGENCE (PROTO-CRYPTO-01): the legacy (Hermes) and HD (web/mobile)
    // paths produce DIFFERENT peerId/identityId for the same seed. A web/mobile
    // user and a Hermes agent restoring the SAME seed are NOT the same peer.
    // This is asserted explicitly so it cannot quietly "become true" or quietly
    // get worse; Cluster B must reconcile Hermes onto the canonical HD path and
    // update these expectations in the SAME change.
    test('KNOWN: legacy (Hermes) peerId DIVERGES from canonical HD peerId', async () => {
      const legacy = await spm.derivePeerId(SEED);
      const hd = await spm.deriveDevicePeerId(SEED, 0);
      expect(legacy).not.toBe(hd);
      expect(legacy).toBe(CANON_LEGACY_PEER_ID);
      expect(hd).toBe(CANON_HD_PEER_ID);
    });

    test('KNOWN: legacy (Hermes) identityId DIVERGES from canonical HD identityId', async () => {
      const hd = await spm.deriveIdentityId(SEED);
      expect(hd).toBe(CANON_HD_IDENTITY_ID);
      expect(CANON_LEGACY_IDENTITY_ID).not.toBe(hd);
    });
  });

  describe('deriveDeviceKeys', () => {
    test('returns full key material for a device', async () => {
      const mnemonic = getMnemonic();
      const result = await spm.deriveDeviceKeys(mnemonic, 0);
      expect(result.peerId).toMatch(/^[0-9a-f]{18}$/);
      expect(result.identityId).toMatch(/^[0-9a-f]{16}$/);
      expect(result.deviceKeys.ecdhKeyPair.publicKey).toBeDefined();
      expect(result.deviceKeys.ecdhKeyPair.privateKey).toBeDefined();
      expect(result.deviceKeys.ecdsaKeyPair.publicKey).toBeDefined();
      expect(result.deviceKeys.ecdsaKeyPair.privateKey).toBeDefined();
      expect(result.identityKeys.ecdhKeyPair.publicKey).toBeDefined();
      expect(result.identityKeys.ecdsaKeyPair.publicKey).toBeDefined();
    });

    test('device 0 and device 1 share the same identityId but different peerIds', async () => {
      const mnemonic = getMnemonic();
      const dev0 = await spm.deriveDeviceKeys(mnemonic, 0);
      const dev1 = await spm.deriveDeviceKeys(mnemonic, 1);
      expect(dev0.identityId).toBe(dev1.identityId);
      expect(dev0.peerId).not.toBe(dev1.peerId);
    });

    test('device keys have different ECDH public keys from identity keys', async () => {
      const mnemonic = getMnemonic();
      const result = await spm.deriveDeviceKeys(mnemonic, 0);
      const devicePubKey = await crypto.subtle.exportKey('spki', result.deviceKeys.ecdhKeyPair.publicKey);
      const identityPubKey = await crypto.subtle.exportKey('spki', result.identityKeys.ecdhKeyPair.publicKey);
      const devHex = Array.from(new Uint8Array(devicePubKey)).map(b => b.toString(16).padStart(2, '0')).join('');
      const idHex = Array.from(new Uint8Array(identityPubKey)).map(b => b.toString(16).padStart(2, '0')).join('');
      expect(devHex).not.toBe(idHex);
    });
  });
});
