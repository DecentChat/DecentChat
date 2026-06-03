/**
 * recovery-finalize.test.ts — REC-QR-NO-VALIDATE
 *
 * Locks in the RecoverAccountScreen finalize contract:
 *  - seedPhraseManager.validate() runs BEFORE finalize touches persisted state
 *  - is-recovered / seed-backed-up flags are only written AFTER success
 *  - flags are rolled back on validation failure AND on onContinue failure
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { SeedPhraseManager } from '@decentchat/protocol';
import {
  finalizeRecovery,
  RECOVERY_FLAG_KEYS,
  type RecoveryStorage,
} from '../src/screens/onboarding/recoveryFinalize';

function createStorage(): RecoveryStorage & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    set: (key, value) => { store.set(key, value); },
    remove: (key) => { store.delete(key); },
  };
}

const manager = new SeedPhraseManager();
const validSeed = manager.generate().mnemonic;
const invalidSeed = 'not actually a real bip39 seed phrase at all here today';

describe('finalizeRecovery (REC-QR-NO-VALIDATE)', () => {
  let storage: ReturnType<typeof createStorage>;

  beforeEach(() => {
    storage = createStorage();
  });

  test('valid seed: validates, then writes is-recovered / seed-backed-up flags after onContinue succeeds', async () => {
    let continued = false;
    await finalizeRecovery(
      { seedPhrase: validSeed, alias: 'Alice' },
      {
        validator: manager,
        storage,
        onContinue: async (payload) => {
          // Flags are written before onContinue runs (so the controller can read them),
          // but only after validation passed.
          expect(storage.store.get(RECOVERY_FLAG_KEYS.isRecovered)).toBe('true');
          expect(payload.isRecovered).toBe(true);
          expect(payload.alias).toBe('Alice');
          continued = true;
        },
      },
    );

    expect(continued).toBe(true);
    expect(storage.store.get(RECOVERY_FLAG_KEYS.isRecovered)).toBe('true');
    expect(storage.store.get(RECOVERY_FLAG_KEYS.seedBackedUp)).toBe('true');
  });

  test('invalid seed: throws and writes NO flags (QR path must not skip validation)', async () => {
    let continued = false;
    await expect(
      finalizeRecovery(
        { seedPhrase: invalidSeed },
        {
          validator: manager,
          storage,
          onContinue: async () => { continued = true; },
        },
      ),
    ).rejects.toThrow();

    expect(continued).toBe(false);
    expect(storage.store.has(RECOVERY_FLAG_KEYS.isRecovered)).toBe(false);
    expect(storage.store.has(RECOVERY_FLAG_KEYS.seedBackedUp)).toBe(false);
    expect(storage.store.size).toBe(0);
  });

  test('onContinue failure: rolls back every flag it wrote (no stale half-recovered state)', async () => {
    await expect(
      finalizeRecovery(
        {
          seedPhrase: validSeed,
          sourcePeerId: 'peer-123',
          signalingServers: ['wss://sig.example'],
        },
        {
          validator: manager,
          storage,
          onContinue: async () => { throw new Error('recovery backend failed'); },
        },
      ),
    ).rejects.toThrow('recovery backend failed');

    // Every flag written during the attempt must be rolled back.
    expect(storage.store.has(RECOVERY_FLAG_KEYS.isRecovered)).toBe(false);
    expect(storage.store.has(RECOVERY_FLAG_KEYS.seedBackedUp)).toBe(false);
    expect(storage.store.has(RECOVERY_FLAG_KEYS.sourcePeer)).toBe(false);
    expect(storage.store.has(RECOVERY_FLAG_KEYS.signaling)).toBe(false);
    expect(storage.store.size).toBe(0);
  });

  test('QR recovery URI payload (peer + signaling) persists those hints on success', async () => {
    await finalizeRecovery(
      {
        seedPhrase: validSeed,
        sourcePeerId: 'peer-abc',
        signalingServers: ['wss://a.example', 'wss://b.example'],
      },
      { validator: manager, storage, onContinue: async () => {} },
    );

    expect(storage.store.get(RECOVERY_FLAG_KEYS.sourcePeer)).toBe('peer-abc');
    expect(JSON.parse(storage.store.get(RECOVERY_FLAG_KEYS.signaling)!)).toEqual([
      'wss://a.example',
      'wss://b.example',
    ]);
  });
});
