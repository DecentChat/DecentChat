export const PRE_KEY_BUNDLE_VERSION = 1 as const;

export type PreKeyType = 'signed' | 'one-time';

export interface SignedPreKeyBundleEntry {
  keyId: number;
  publicKey: string;
  signature: string;
  createdAt: number;
  expiresAt: number;
}

export interface OneTimePreKeyBundleEntry {
  keyId: number;
  publicKey: string;
  createdAt: number;
}

export interface PreKeyBundle {
  version: typeof PRE_KEY_BUNDLE_VERSION;
  peerId: string;
  generatedAt: number;
  signingPublicKey: string;
  signedPreKey: SignedPreKeyBundleEntry;
  oneTimePreKeys: OneTimePreKeyBundleEntry[];
  /**
   * ECDSA signature (base64) over the whole bundle — see
   * {@link serializePreKeyBundleForSigning}. Binds the one-time pre-keys (which
   * have no individual signature) to the identity signing key so an untrusted
   * relay cannot swap or inject one-time pre-keys while the signedPreKey
   * signature still verifies. Optional for backwards compatibility with bundles
   * generated before whole-bundle signing existed; such bundles must have their
   * (unverifiable) one-time pre-keys dropped on first receipt from the network.
   *
   * NOTE: this signature is verified only at the network trust boundary (on
   * first receipt). After a receiver locally consumes a one-time pre-key the
   * remaining set is a sender-signed subset, but the signature no longer matches
   * it; the receiver — which has no access to the sender's private key — strips
   * this field when it mutates the one-time set locally and trusts the persisted
   * subset on reload (the signed pre-key signature is still re-verified).
   */
  bundleSignature?: string;
}

/**
 * Canonical, deterministic serialization of a pre-key bundle for whole-bundle
 * signing/verification. Covers every field a relay could tamper with: the
 * signing key, the signed pre-key, and the full one-time pre-key set (keyId +
 * publicKey + createdAt). The one-time pre-keys are sorted by keyId so signer
 * and verifier agree regardless of transport ordering. The bundleSignature
 * field itself is intentionally excluded.
 */
export function serializePreKeyBundleForSigning(
  bundle: Pick<
    PreKeyBundle,
    'version' | 'peerId' | 'generatedAt' | 'signingPublicKey' | 'signedPreKey' | 'oneTimePreKeys'
  >,
): string {
  const oneTimePreKeys = bundle.oneTimePreKeys
    .slice()
    .sort((a, b) => a.keyId - b.keyId)
    .map((entry) => `${entry.keyId}:${entry.publicKey}:${entry.createdAt}`);

  return JSON.stringify({
    v: bundle.version,
    peerId: bundle.peerId,
    generatedAt: bundle.generatedAt,
    signingPublicKey: bundle.signingPublicKey,
    signedPreKey: {
      keyId: bundle.signedPreKey.keyId,
      publicKey: bundle.signedPreKey.publicKey,
      signature: bundle.signedPreKey.signature,
      createdAt: bundle.signedPreKey.createdAt,
      expiresAt: bundle.signedPreKey.expiresAt,
    },
    oneTimePreKeys,
  });
}

export interface PersistedLocalPreKeyRecord {
  keyId: number;
  publicKey: string;
  privateKey: string;
  createdAt: number;
}

export interface PersistedSignedPreKeyRecord extends PersistedLocalPreKeyRecord {
  signature: string;
  expiresAt: number;
}

export interface PersistedLocalPreKeyState {
  version: typeof PRE_KEY_BUNDLE_VERSION;
  generatedAt: number;
  signedPreKey: PersistedSignedPreKeyRecord;
  oneTimePreKeys: PersistedLocalPreKeyRecord[];
  nextOneTimePreKeyId: number;
}

export interface PreKeySessionInitPayload {
  type: 'pre-key-session-init';
  bundleVersion: typeof PRE_KEY_BUNDLE_VERSION;
  selectedPreKeyId: number;
  selectedPreKeyType: PreKeyType;
  senderEphemeralPublicKey: string;
  createdAt: number;
}

export interface PreKeyBundlePublishMessage {
  type: 'pre-key-bundle.publish';
  bundle: PreKeyBundle;
}

export interface PreKeyBundleRequestMessage {
  type: 'pre-key-bundle.request';
}

export interface PreKeyBundleResponseMessage {
  type: 'pre-key-bundle.response';
  bundle?: PreKeyBundle;
  notAvailable?: boolean;
}

export type PreKeyBundleFetchQuerySource = 'custodian-targeted' | 'peer-broadcast';

export interface PreKeyBundleFetchMessage {
  type: 'pre-key-bundle.fetch';
  requestId: string;
  ownerPeerId: string;
  workspaceId?: string;
  querySource?: PreKeyBundleFetchQuerySource;
}

export interface PreKeyBundleFetchResponseMessage {
  type: 'pre-key-bundle.fetch-response';
  requestId: string;
  ownerPeerId: string;
  workspaceId?: string;
  querySource?: PreKeyBundleFetchQuerySource;
  bundle?: PreKeyBundle;
  notAvailable?: boolean;
}
