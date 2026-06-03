/**
 * recoveryFinalize — shared logic for the RecoverAccountScreen finalize step.
 *
 * Extracted into a pure helper so both the QR/recovery-URI path and the manual
 * seed-entry path go through the SAME validation + persisted-flag handling, and
 * so the behavior can be unit-tested without rendering the Svelte component.
 *
 * Contract (REC-QR-NO-VALIDATE):
 *  1. The seed phrase is validated BEFORE any persisted flag is written.
 *  2. is-recovered / seed-backed-up (and recovery source/signaling) flags are
 *     only written AFTER onContinue resolves successfully.
 *  3. If validation fails OR onContinue throws, NO stale flags are left behind.
 */

export interface RecoveryStorage {
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface SeedValidator {
  validate(mnemonic: string): { valid: boolean; error?: string };
}

export interface FinalizeRecoveryInput {
  seedPhrase: string;
  alias?: string;
  sourcePeerId?: string;
  signalingServers?: string[];
}

export interface FinalizeRecoveryDeps {
  validator: SeedValidator;
  storage: RecoveryStorage;
  onContinue?: (payload: {
    seedPhrase: string;
    alias: string;
    isRecovered: true;
    sourcePeerId?: string;
    signalingServers?: string[];
  }) => void | Promise<void>;
}

export const RECOVERY_FLAG_KEYS = {
  isRecovered: 'decentchat-is-recovered',
  seedBackedUp: 'decentchat-seed-backed-up',
  sourcePeer: 'decentchat-recovery-source-peer',
  signaling: 'decentchat-recovery-signaling',
} as const;

export function normalizeSeedPhrase(seedPhrase: string): string {
  return seedPhrase.trim().toLowerCase().replace(/\s+/g, ' ');
}

/**
 * Validate the seed phrase, then (only on success) write the recovery flags and
 * invoke onContinue. Any failure rolls back every flag this call wrote.
 *
 * @throws if the seed phrase is invalid or onContinue rejects.
 */
export async function finalizeRecovery(
  input: FinalizeRecoveryInput,
  deps: FinalizeRecoveryDeps,
): Promise<void> {
  const normalizedSeed = normalizeSeedPhrase(input.seedPhrase);
  const normalizedAlias = (input.alias ?? '').trim();

  // (1) Validate before touching any persisted state.
  const validation = deps.validator.validate(normalizedSeed);
  if (!validation.valid) {
    throw new Error(validation.error || 'Invalid seed phrase.');
  }

  // (2) Track every flag we set so we can roll back on failure.
  const writtenKeys: string[] = [];
  const setFlag = (key: string, value: string): void => {
    deps.storage.set(key, value);
    writtenKeys.push(key);
  };

  setFlag(RECOVERY_FLAG_KEYS.isRecovered, 'true');
  setFlag(RECOVERY_FLAG_KEYS.seedBackedUp, 'true');

  if (input.sourcePeerId) {
    setFlag(RECOVERY_FLAG_KEYS.sourcePeer, input.sourcePeerId);
  } else {
    deps.storage.remove(RECOVERY_FLAG_KEYS.sourcePeer);
  }

  if (input.signalingServers && input.signalingServers.length > 0) {
    setFlag(RECOVERY_FLAG_KEYS.signaling, JSON.stringify(input.signalingServers));
  } else {
    deps.storage.remove(RECOVERY_FLAG_KEYS.signaling);
  }

  try {
    await deps.onContinue?.({
      seedPhrase: normalizedSeed,
      alias: normalizedAlias,
      isRecovered: true,
      sourcePeerId: input.sourcePeerId,
      signalingServers: input.signalingServers,
    });
  } catch (error) {
    // (3) Roll back so a failed recovery does not leave half-recovered flags.
    for (const key of writtenKeys) {
      deps.storage.remove(key);
    }
    throw error;
  }
}
