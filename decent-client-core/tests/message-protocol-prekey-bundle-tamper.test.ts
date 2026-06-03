import { describe, expect, test } from 'bun:test';
import { CryptoManager } from '@decentchat/protocol';
import type { PreKeyBundle, SerializedRatchetState } from '@decentchat/protocol';
import { MessageProtocol } from '../src/messages/MessageProtocol';

/**
 * PROTO-CRYPTO-07 — one-time pre-keys must be bound to the identity.
 *
 * The signed pre-key carries an ECDSA signature, but the one-time pre-keys do
 * not. Bundles travel via custodian / peer-broadcast (potentially untrusted
 * relays). Before the fix, a relay could swap or inject one-time pre-keys while
 * signingPublicKey + signedPreKey still verified, steering the initiator onto
 * attacker-influenced ephemeral material.
 *
 * The fix signs the WHOLE bundle with the identity ECDSA key. These tests assert
 * tampered one-time pre-keys are rejected (dropped) even though the per-field
 * signed pre-key signature still verifies — and that a receiver's own
 * locally-consumed bundle keeps its remaining one-time keys on reload.
 */

function basePersistence() {
  return {
    save: async (_p: string, _s: SerializedRatchetState) => {},
    load: async (_p: string) => null,
    delete: async (_p: string) => {},
  };
}

async function buildBobBundle(): Promise<{ bundle: PreKeyBundle; alice: MessageProtocol }> {
  const bobCrypto = new CryptoManager();
  const bobSigning = await bobCrypto.generateSigningKeyPair();
  const bob = new MessageProtocol(bobCrypto, 'bob-peer');
  bob.setPersistence({
    ...basePersistence(),
    saveLocalPreKeyState: async () => {},
    loadLocalPreKeyState: async () => null,
  });
  await bob.init(bobSigning);
  const bundle = await bob.createPreKeyBundle();

  const aliceCrypto = new CryptoManager();
  const aliceSigning = await aliceCrypto.generateSigningKeyPair();
  const alice = new MessageProtocol(aliceCrypto, 'alice-peer');
  alice.setPersistence(basePersistence());
  await alice.init(aliceSigning);

  return { bundle, alice };
}

async function freshEcdhPublicKeyBase64(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const raw = await crypto.subtle.exportKey('raw', pair.publicKey);
  const bytes = new Uint8Array(raw);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

describe('pre-key bundle one-time pre-key tamper rejection (PROTO-CRYPTO-07)', () => {
  test('honest bundle is signed and accepted with its one-time pre-keys intact', async () => {
    const { bundle, alice } = await buildBobBundle();
    expect(bundle.bundleSignature).toBeTruthy();
    expect(bundle.oneTimePreKeys.length).toBeGreaterThan(0);

    const stored = await alice.storePeerPreKeyBundle('bob-peer', bundle);
    expect(stored).toBe(true);

    const result = await alice.getPeerPreKeyBundle('bob-peer');
    expect(result).not.toBeNull();
    expect(result!.oneTimePreKeys.length).toBe(bundle.oneTimePreKeys.length);
  });

  test('relay SWAPPING a one-time pre-key public key is rejected (OTKs dropped)', async () => {
    const { bundle, alice } = await buildBobBundle();
    expect(bundle.oneTimePreKeys.length).toBeGreaterThan(0);

    // signingPublicKey + signedPreKey remain untouched (they still verify);
    // only an attacker-controlled OTK public key is swapped in.
    const tampered: PreKeyBundle = structuredClone(bundle);
    tampered.oneTimePreKeys[0] = {
      ...tampered.oneTimePreKeys[0]!,
      publicKey: await freshEcdhPublicKeyBase64(),
    };

    const stored = await alice.storePeerPreKeyBundle('bob-peer', tampered);
    // The signed pre-key still verifies, so the bundle isn't rejected outright,
    // but the tampered one-time pre-keys must NOT be trusted.
    expect(stored).toBe(true);
    const result = await alice.getPeerPreKeyBundle('bob-peer');
    expect(result!.oneTimePreKeys.length).toBe(0);
  });

  test('relay INJECTING an extra one-time pre-key is rejected (OTKs dropped)', async () => {
    const { bundle, alice } = await buildBobBundle();

    const tampered: PreKeyBundle = structuredClone(bundle);
    const maxId = Math.max(...tampered.oneTimePreKeys.map((k) => k.keyId), 0);
    tampered.oneTimePreKeys.push({
      keyId: maxId + 1,
      publicKey: await freshEcdhPublicKeyBase64(),
      createdAt: Date.now(),
    });

    const stored = await alice.storePeerPreKeyBundle('bob-peer', tampered);
    expect(stored).toBe(true);
    const result = await alice.getPeerPreKeyBundle('bob-peer');
    expect(result!.oneTimePreKeys.length).toBe(0);
  });

  test('legacy bundle with no whole-bundle signature drops one-time pre-keys', async () => {
    const { bundle, alice } = await buildBobBundle();

    const legacy: PreKeyBundle = structuredClone(bundle);
    delete legacy.bundleSignature; // simulate a pre-fix bundle

    const stored = await alice.storePeerPreKeyBundle('bob-peer', legacy);
    // Signed pre-key still verifies, so the bundle is usable, but unsigned OTKs
    // are not trusted.
    expect(stored).toBe(true);
    const result = await alice.getPeerPreKeyBundle('bob-peer');
    expect(result!.oneTimePreKeys.length).toBe(0);
  });

  test('tampering with signingPublicKey still fails (signed pre-key check)', async () => {
    const { bundle, alice } = await buildBobBundle();

    const attackerCrypto = new CryptoManager();
    const attackerSigning = await attackerCrypto.generateSigningKeyPair();
    const tampered: PreKeyBundle = structuredClone(bundle);
    tampered.signingPublicKey = await attackerCrypto.exportPublicKey(attackerSigning.publicKey);

    const stored = await alice.storePeerPreKeyBundle('bob-peer', tampered);
    expect(stored).toBe(false);
  });

  test('consuming a one-time pre-key keeps the remaining OTKs on persisted reload (no stale-signature drop)', async () => {
    // This is the consumedBundle (~line 595) whole-bundle-signature mismatch
    // regression: after consuming one OTK the persisted bundle previously kept a
    // STALE bundleSignature (over the original OTK set), so on reload the
    // surviving OTKs were (wrongly) dropped as tampering. The fix strips the
    // signature when locally mutating OTKs and trusts the persisted subset on
    // reload (a receiver cannot re-sign with Bob's private key).
    const bobCrypto = new CryptoManager();
    const bobSigning = await bobCrypto.generateSigningKeyPair();
    const bob = new MessageProtocol(bobCrypto, 'bob-peer');
    bob.setPersistence({
      ...basePersistence(),
      saveLocalPreKeyState: async () => {},
      loadLocalPreKeyState: async () => null,
    });
    await bob.init(bobSigning);
    const bobBundle = await bob.createPreKeyBundle();
    expect(bobBundle.oneTimePreKeys.length).toBeGreaterThan(1);
    const initialCount = bobBundle.oneTimePreKeys.length;

    // Persistence that round-trips bundles (mirrors IndexedDB): whatever the
    // consume path writes is what a later reload reads.
    const store = new Map<string, PreKeyBundle>();
    const persistence = {
      ...basePersistence(),
      savePreKeyBundle: async (peerId: string, b: PreKeyBundle) => {
        store.set(peerId, structuredClone(b));
      },
      loadPreKeyBundle: async (peerId: string) => {
        const b = store.get(peerId);
        return b ? structuredClone(b) : null;
      },
      deletePreKeyBundle: async (peerId: string) => {
        store.delete(peerId);
      },
    };

    const aliceCrypto = new CryptoManager();
    const aliceSigning = await aliceCrypto.generateSigningKeyPair();
    const alice = new MessageProtocol(aliceCrypto, 'alice-peer');
    alice.setPersistence(persistence);
    await alice.init(aliceSigning);

    expect(await alice.storePeerPreKeyBundle('bob-peer', bobBundle)).toBe(true);

    // Encrypting to Bob consumes exactly one one-time pre-key and persists the
    // reduced (signature-stripped) bundle via savePreKeyBundle.
    await alice.encryptMessage('bob-peer', 'first message');
    const persistedAfterConsume = store.get('bob-peer')!;
    expect(persistedAfterConsume.oneTimePreKeys.length).toBe(initialCount - 1);
    expect(persistedAfterConsume.bundleSignature).toBeUndefined();

    // A fresh controller (cold reload) must load the persisted consumed bundle
    // through the 'persistence' verification path and KEEP the remaining OTKs.
    const alice2 = new MessageProtocol(aliceCrypto, 'alice-peer');
    alice2.setPersistence(persistence);
    await alice2.init(aliceSigning);

    const reloaded = await alice2.getPeerPreKeyBundle('bob-peer');
    expect(reloaded).not.toBeNull();
    // The remaining OTKs survive — they are NOT dropped as stale-signature tampering.
    expect(reloaded!.oneTimePreKeys.length).toBe(initialCount - 1);
  });
});
