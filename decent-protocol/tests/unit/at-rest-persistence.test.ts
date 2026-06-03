/**
 * PROTO-CRYPTO-02 — At-rest encryption persistence contract (Cluster C)
 *
 * Guards the contract the mobile (and web) clients depend on once
 * `setAtRestEncryption()` is wired: when an AtRestEncryption handler is active,
 * the content that PersistentStore actually *writes* to storage is `enc:v1:`
 * prefixed ciphertext — never plaintext — and reads transparently decrypt it.
 *
 * The existing at-rest-encryption.test.ts covers AtRestEncryption.encrypt() in
 * isolation; this pins the PersistentStore *integration* (saveMessage /
 * saveMessages / read-back) without needing a real IndexedDB by stubbing the
 * low-level put/read primitives and inspecting what is persisted.
 */

import { describe, test, expect, beforeEach } from 'bun:test';
import { AtRestEncryption } from '../../src/storage/AtRestEncryption';
import { PersistentStore } from '../../src/storage/PersistentStore';

const ENC_PREFIX = 'enc:v1:';

async function makeReadyEncryption(): Promise<AtRestEncryption> {
  const enc = new AtRestEncryption();
  // 32-byte deterministic master seed (content only matters for round-trip).
  await enc.init(new Uint8Array(32).fill(7).buffer);
  expect(enc.ready).toBe(true);
  return enc;
}

/**
 * Build a PersistentStore whose IndexedDB primitives are replaced by an
 * in-memory record table so we can assert exactly what bytes get persisted.
 */
function makeInMemoryStore(): { store: PersistentStore; persisted: Map<string, any> } {
  const persisted = new Map<string, any>();
  const store = Object.create(PersistentStore.prototype) as any;

  // Stub the single-record writer used by saveMessage().
  store.put = async (_storeName: string, record: any) => {
    persisted.set(record.id, record);
  };

  // Stub the batch writer path used by saveMessages() (it talks to getDB()).
  store.getDB = () => ({
    transaction: () => {
      const tx: any = {
        oncomplete: null as null | (() => void),
        onerror: null as null | (() => void),
        error: null,
        objectStore: () => ({
          put: (record: any) => persisted.set(record.id, record),
        }),
      };
      // Resolve on the next microtask so saveMessages() can attach oncomplete.
      queueMicrotask(() => tx.oncomplete?.());
      return tx;
    },
  });

  return { store: store as PersistentStore, persisted };
}

describe('PROTO-CRYPTO-02: at-rest encryption persistence contract', () => {
  let enc: AtRestEncryption;

  beforeEach(async () => {
    enc = await makeReadyEncryption();
  });

  test('saveMessage persists enc:v1: ciphertext, not plaintext', async () => {
    const { store, persisted } = makeInMemoryStore();
    store.setAtRestEncryption(enc);

    await store.saveMessage({ id: 'm1', channelId: 'c1', timestamp: 1, content: 'top secret' });

    const record = persisted.get('m1');
    expect(record).toBeDefined();
    expect(typeof record.content).toBe('string');
    expect(record.content.startsWith(ENC_PREFIX)).toBe(true);
    expect(record.content).not.toContain('top secret');
    // Metadata stays plaintext for indexing.
    expect(record.channelId).toBe('c1');
    expect(record.timestamp).toBe(1);
  });

  test('saveMessages batch-encrypts every record content', async () => {
    const { store, persisted } = makeInMemoryStore();
    store.setAtRestEncryption(enc);

    await store.saveMessages([
      { id: 'a', channelId: 'c1', timestamp: 1, content: 'alpha' },
      { id: 'b', channelId: 'c1', timestamp: 2, content: 'bravo' },
    ]);

    for (const id of ['a', 'b']) {
      const record = persisted.get(id);
      expect(record.content.startsWith(ENC_PREFIX)).toBe(true);
    }
    expect(persisted.get('a').content).not.toContain('alpha');
    expect(persisted.get('b').content).not.toContain('bravo');
  });

  test('persisted ciphertext round-trips back to the original plaintext', async () => {
    const { store, persisted } = makeInMemoryStore();
    store.setAtRestEncryption(enc);

    await store.saveMessage({ id: 'm2', channelId: 'c1', timestamp: 3, content: 'round trip me' });
    const stored = persisted.get('m2').content as string;

    expect(AtRestEncryption.isEncrypted(stored)).toBe(true);
    expect(await enc.decrypt(stored)).toBe('round trip me');
  });

  test('without at-rest encryption wired, content is persisted as plaintext (no double-prefix)', async () => {
    const { store, persisted } = makeInMemoryStore();
    // setAtRestEncryption NOT called.

    await store.saveMessage({ id: 'm3', channelId: 'c1', timestamp: 4, content: 'plain' });

    expect(persisted.get('m3').content).toBe('plain');
    expect(persisted.get('m3').content.startsWith(ENC_PREFIX)).toBe(false);
  });

  test('encryption disabled mid-session (null) reverts to plaintext persistence', async () => {
    const { store, persisted } = makeInMemoryStore();
    store.setAtRestEncryption(enc);
    await store.saveMessage({ id: 'enc', channelId: 'c1', timestamp: 5, content: 'secret' });
    expect(persisted.get('enc').content.startsWith(ENC_PREFIX)).toBe(true);

    store.setAtRestEncryption(null);
    await store.saveMessage({ id: 'clear', channelId: 'c1', timestamp: 6, content: 'cleartext' });
    expect(persisted.get('clear').content).toBe('cleartext');
  });
});
