import { describe, expect, test } from 'bun:test';
import { MobileController } from '../src/app/MobileController';

/**
 * PROTO-CRYPTO-02 — mobile must encrypt message content at rest.
 *
 * Web (and Hermes) wire AtRestEncryption into the PersistentStore so persisted
 * message content is stored as `enc:v1:…` rather than verbatim plaintext. Mobile
 * — the most-stolen platform — previously never called setAtRestEncryption, so
 * PersistentStore.saveMessage stored content in plaintext.
 *
 * MobileController.bootstrapIdentity now derives the same master seed as web and
 * keys the PersistentStore's at-rest cipher. This test asserts that after
 * bootstrap, persisted content is encrypted (enc:v1: prefixed) and round-trips.
 */

// A fixed, valid mnemonic (project SeedPhraseManager checksum) for deterministic
// derivation.
const TEST_SEED = 'hub dad isolate maze click deputy iron chunk north flight doll betray';

/**
 * Build a controller whose PersistentStore never touches IndexedDB: settings are
 * backed by an in-memory map and `put` captures the would-be-stored record.
 */
function createBootstrapController(): { controller: MobileController; stored: any[] } {
  const controller = new MobileController();

  // KeyStore persists to IndexedDB (unavailable under bun); stub the writes used
  // by bootstrapIdentity.
  const keyStore = controller.keyStore as any;
  keyStore.storeECDHKeyPair = async () => {};
  keyStore.storeECDSAKeyPair = async () => {};

  const persistent = controller.persistentStore as any;

  const settings = new Map<string, unknown>();
  persistent.getSetting = async (key: string) => settings.get(key);
  persistent.saveSetting = async (key: string, value: unknown) => {
    settings.set(key, value);
  };
  // Pre-key + ratchet persistence used at the tail of bootstrapIdentity.
  persistent.saveRatchetState = async () => {};
  persistent.getRatchetState = async () => null;
  persistent.deleteRatchetState = async () => {};
  persistent.savePreKeyBundle = async () => {};
  persistent.getPreKeyBundle = async () => null;
  persistent.deletePreKeyBundle = async () => {};
  persistent.saveLocalPreKeyState = async () => {};
  persistent.getLocalPreKeyState = async () => null;
  persistent.deleteLocalPreKeyState = async () => {};

  // Capture what saveMessage would persist (saveMessage applies at-rest encryption
  // before calling put). We keep the real saveMessage + setAtRestEncryption.
  const stored: any[] = [];
  persistent.put = async (_store: string, record: any) => {
    stored.push(record);
  };

  return { controller, stored };
}

describe('MobileController at-rest encryption (PROTO-CRYPTO-02)', () => {
  test('bootstrapIdentity wires AtRestEncryption so saveMessage encrypts content', async () => {
    const { controller, stored } = createBootstrapController();

    await (controller as any).bootstrapIdentity({ seedPhrase: TEST_SEED });

    // The cipher is keyed and ready.
    expect((controller.persistentStore as any).atRest?.ready).toBe(true);

    await controller.persistentStore.saveMessage({
      id: 'm1',
      channelId: 'ch-1',
      senderId: 'me-peer',
      content: 'top secret plaintext',
      timestamp: Date.now(),
    });

    expect(stored.length).toBeGreaterThanOrEqual(1);
    const record = stored.find((r) => r.id === 'm1');
    expect(record).toBeTruthy();
    // Content is encrypted at rest, NOT stored verbatim.
    expect(typeof record.content).toBe('string');
    expect(record.content.startsWith('enc:v1:')).toBe(true);
    expect(record.content).not.toContain('top secret plaintext');
    // Indexing metadata stays in the clear.
    expect(record.channelId).toBe('ch-1');
    expect(record.senderId).toBe('me-peer');
  });

  test('encrypted content round-trips back to plaintext', async () => {
    const { controller } = createBootstrapController();
    await (controller as any).bootstrapIdentity({ seedPhrase: TEST_SEED });

    const atRest = (controller.persistentStore as any).atRest;
    const encrypted = await atRest.encrypt('hello world');
    expect(encrypted.startsWith('enc:v1:')).toBe(true);
    expect(await atRest.decrypt(encrypted)).toBe('hello world');
  });
});
