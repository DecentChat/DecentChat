/**
 * PROTO-CRYPTO-08 — Duplicate / retransmitted pre-key session-init handling.
 *
 * The first message of a brand-new DM (or Hermes first-contact) is delivered as a
 * pre-key session-init envelope. If that envelope is received again (e.g. the sender
 * retransmits the conversation's first message after a crash that landed between the
 * receiver decrypting and persisting it), the protocol must decrypt it idempotently
 * instead of throwing — a throw causes the caller to clear the ratchet and permanently
 * drop the least-redundant first message.
 */

import { describe, expect, test } from 'bun:test';
import { CryptoManager } from '@decentchat/protocol';
import type { PreKeySessionEnvelope, SerializedRatchetState } from '@decentchat/protocol';
import { MessageProtocol } from '../src/messages/MessageProtocol';

function createBasePersistence() {
  return {
    save: async (_peerId: string, _state: SerializedRatchetState) => {},
    load: async (_peerId: string) => null,
    delete: async (_peerId: string) => {},
  };
}

async function setupPreKeyPair() {
  const aliceCrypto = new CryptoManager();
  const aliceSigning = await aliceCrypto.generateSigningKeyPair();

  const bobCrypto = new CryptoManager();
  const bobSigning = await bobCrypto.generateSigningKeyPair();

  const alice = new MessageProtocol(aliceCrypto, 'alice-peer');
  const bob = new MessageProtocol(bobCrypto, 'bob-peer');

  alice.setPersistence(createBasePersistence());
  bob.setPersistence(createBasePersistence());

  await alice.init(aliceSigning);
  await bob.init(bobSigning);

  // Bob publishes a pre-key bundle; Alice caches it so she can bootstrap a session.
  const bobBundle = await bob.createPreKeyBundle();
  const stored = await alice.storePeerPreKeyBundle('bob-peer', bobBundle);
  expect(stored).toBe(true);

  return { alice, bob, aliceSigning, bobSigning };
}

describe('MessageProtocol duplicate pre-key session-init (PROTO-CRYPTO-08)', () => {
  test('re-decrypts a retransmitted first-message session-init idempotently instead of throwing', async () => {
    const { alice, bob, aliceSigning } = await setupPreKeyPair();

    // Alice sends the very first message of the conversation as a session-init envelope.
    const envelope = (await alice.encryptMessage('bob-peer', 'first message of the DM')) as PreKeySessionEnvelope;
    expect(envelope.protocolVersion).toBe(3);
    expect(envelope.sessionInit?.type).toBe('pre-key-session-init');

    // Bob decrypts it the first time — establishes the ratchet.
    const first = await bob.decryptMessage('alice-peer', envelope, aliceSigning.publicKey);
    expect(first).toBe('first message of the DM');
    expect(bob.hasSharedSecret('alice-peer')).toBe(true);

    // The SAME envelope is delivered again (retransmit). It must not throw and must
    // re-decrypt to the same plaintext (caller-side message-id dedup avoids double-apply).
    const replay = await bob.decryptMessage('alice-peer', envelope, aliceSigning.publicKey);
    expect(replay).toBe('first message of the DM');

    // The established session keeps working for the next ratchet message.
    const next = await alice.encryptMessage('bob-peer', 'second message');
    const decryptedNext = await bob.decryptMessage('alice-peer', next, aliceSigning.publicKey);
    expect(decryptedNext).toBe('second message');
  });

  test('replay does not clear or corrupt the established ratchet state', async () => {
    const { alice, bob, aliceSigning } = await setupPreKeyPair();

    const envelope = (await alice.encryptMessage('bob-peer', 'hello')) as PreKeySessionEnvelope;
    await bob.decryptMessage('alice-peer', envelope, aliceSigning.publicKey);

    // A few duplicate deliveries in a row must remain idempotent and non-throwing.
    for (let i = 0; i < 3; i++) {
      const replay = await bob.decryptMessage('alice-peer', envelope, aliceSigning.publicKey);
      expect(replay).toBe('hello');
      expect(bob.hasSharedSecret('alice-peer')).toBe(true);
    }

    // Forward ratchet still advances correctly after the replays.
    const m2 = await alice.encryptMessage('bob-peer', 'world');
    expect(await bob.decryptMessage('alice-peer', m2, aliceSigning.publicKey)).toBe('world');
  });

  test('a tampered duplicate session-init is ignored (no-op), not fatal', async () => {
    const { alice, bob, aliceSigning } = await setupPreKeyPair();

    const envelope = (await alice.encryptMessage('bob-peer', 'genuine first message')) as PreKeySessionEnvelope;
    expect(await bob.decryptMessage('alice-peer', envelope, aliceSigning.publicKey)).toBe('genuine first message');

    // Tamper with the signature on a duplicate. Idempotent re-handling must return null
    // (signature mismatch) rather than throwing — so the caller does not clear the ratchet.
    const tampered: PreKeySessionEnvelope = {
      ...envelope,
      signature: btoa('this-is-not-a-valid-signature'),
    };
    const result = await bob.decryptMessage('alice-peer', tampered, aliceSigning.publicKey);
    expect(result).toBeNull();

    // Genuine session remains intact and usable.
    expect(bob.hasSharedSecret('alice-peer')).toBe(true);
    const m = await alice.encryptMessage('bob-peer', 'still works');
    expect(await bob.decryptMessage('alice-peer', m, aliceSigning.publicKey)).toBe('still works');
  });
});
