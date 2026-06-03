/**
 * PROTO-CRYPTO-08 — Duplicate session-init / first-message retransmit (Cluster E)
 *
 * The transport retransmits at-least-once, so Bob can receive Alice's VERY FIRST
 * encrypted message (the one that drives the responder's initial DH ratchet
 * step) more than once. This pins the ratchet-layer contract:
 *
 *   1. The first message decrypts exactly once.
 *   2. A byte-for-byte retransmit of that first message does NOT decrypt a second
 *      time (the message key was consumed) — so the application dedup layer can
 *      safely drop it, and a replayed ciphertext cannot be silently re-accepted.
 *   3. Crucially, processing the duplicate must NOT corrupt the ratchet: Bob can
 *      still decrypt the genuine *next* message after seeing the duplicate.
 *
 * The pre-existing `double-ratchet.test.ts` "cannot replay a message" case had no
 * assertions; this closes that gap.
 */

import { describe, test, expect } from 'bun:test';
import { DoubleRatchet } from '../../src/crypto/DoubleRatchet';
import type { RatchetState, RatchetMessage } from '../../src/crypto/DoubleRatchet';

async function createSharedSecret(): Promise<ArrayBuffer> {
  const a = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const b = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  return crypto.subtle.deriveBits({ name: 'ECDH', public: b.publicKey }, a.privateKey, 256);
}

async function createPair(): Promise<{ alice: RatchetState; bob: RatchetState }> {
  const bobDH = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const sharedSecret = await createSharedSecret();
  const alice = await DoubleRatchet.initAlice(sharedSecret, bobDH.publicKey);
  const bob = await DoubleRatchet.initBob(sharedSecret, bobDH);
  return { alice, bob };
}

/** Deep-clone a wire message so a retransmit is genuinely a separate object. */
function cloneMessage(msg: RatchetMessage): RatchetMessage {
  return {
    header: { ...msg.header },
    ciphertext: msg.ciphertext,
    iv: msg.iv,
  };
}

describe('PROTO-CRYPTO-08: duplicate session-init / first-message retransmit', () => {
  test('first message decrypts exactly once; its retransmit does not decrypt again', async () => {
    const { alice, bob } = await createPair();

    const first = await DoubleRatchet.encrypt(alice, 'session-init: hello bob');
    const retransmit = cloneMessage(first);

    // 1. First delivery succeeds (drives Bob's initial ratchet step).
    expect(await DoubleRatchet.decrypt(bob, first)).toBe('session-init: hello bob');

    // 2. The retransmit must NOT yield the plaintext again — the message key was
    //    consumed, so the ratchet rejects the duplicate rather than re-accepting
    //    a replayed ciphertext.
    await expect(DoubleRatchet.decrypt(bob, retransmit)).rejects.toThrow();
  });

  test('processing the duplicate does not corrupt the ratchet (next genuine message still decrypts)', async () => {
    const { alice, bob } = await createPair();

    const first = await DoubleRatchet.encrypt(alice, 'first');
    const retransmit = cloneMessage(first);
    const second = await DoubleRatchet.encrypt(alice, 'second');

    expect(await DoubleRatchet.decrypt(bob, first)).toBe('first');

    // Duplicate arrives (and is rejected) before the genuine second message.
    await expect(DoubleRatchet.decrypt(bob, retransmit)).rejects.toThrow();

    // The genuine next message must still decrypt — the duplicate did not advance
    // or poison Bob's receiving chain.
    expect(await DoubleRatchet.decrypt(bob, second)).toBe('second');
  });

  test('duplicate of first message after a reply round-trip still does not re-decrypt', async () => {
    const { alice, bob } = await createPair();

    const first = await DoubleRatchet.encrypt(alice, 'first');
    const retransmit = cloneMessage(first);

    expect(await DoubleRatchet.decrypt(bob, first)).toBe('first');

    // Bob replies — performs a DH ratchet on Alice's side when she decrypts.
    const reply = await DoubleRatchet.encrypt(bob, 'hi alice');
    expect(await DoubleRatchet.decrypt(alice, reply)).toBe('hi alice');

    // A late retransmit of Alice's original first message must still not decrypt
    // again on Bob (its key was consumed before the direction switch).
    await expect(DoubleRatchet.decrypt(bob, retransmit)).rejects.toThrow();

    // And the live session keeps working in both directions.
    const next = await DoubleRatchet.encrypt(alice, 'still here');
    expect(await DoubleRatchet.decrypt(bob, next)).toBe('still here');
  });
});
