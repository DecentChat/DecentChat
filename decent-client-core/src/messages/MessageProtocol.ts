/**
 * MessageProtocol - Handles message encryption/decryption and protocol format
 *
 * Uses DoubleRatchet (Signal-style) for forward secrecy.
 * Falls back to legacy MessageCipher for peers that haven't upgraded.
 */

import {
  CryptoManager,
  MessageCipher,
  DoubleRatchet,
  serializeRatchetState,
  deserializeRatchetState,
  PRE_KEY_BUNDLE_VERSION,
  DEFAULT_PRE_KEY_LIFECYCLE_POLICY,
  decideSignedPreKeyLifecycle,
  planLocalOneTimePreKeyLifecycle,
  normalizePeerPreKeyBundle as normalizePeerPreKeyBundlePolicy,
  hasPeerPreKeyBundleChanged,
  serializePreKeyBundleForSigning,
} from '@decentchat/protocol';
import type {
  KeyPair,
  RatchetState,
  PreKeyBundle,
  PersistedLocalPreKeyState,
  PreKeyType,
  EnvelopeMetadata,
  RatchetEnvelope,
  PreKeySessionEnvelope,
  LegacyEnvelope,
  MessageEnvelope,
  HandshakeData,
  RatchetPersistence,
} from '@decentchat/protocol';
export type {
  EnvelopeMetadata,
  RatchetEnvelope,
  PreKeySessionEnvelope,
  LegacyEnvelope,
  MessageEnvelope,
  HandshakeData,
  RatchetPersistence,
};

interface LocalPreKeyRuntimeRecord {
  keyId: number;
  publicKey: CryptoKey;
  privateKey: CryptoKey;
  createdAt: number;
}

interface LocalSignedPreKeyRuntimeRecord extends LocalPreKeyRuntimeRecord {
  signature: string;
  expiresAt: number;
}

const PRE_KEY_POLICY = DEFAULT_PRE_KEY_LIFECYCLE_POLICY;

/**
 * How many one-time pre-keys to generate synchronously at startup.
 * The remaining keys up to targetOneTimePreKeys are generated in the background
 * to avoid blocking the UI thread. Firefox P-256 generateKey is ~600ms each,
 * so generating all 20 at once would freeze the UI for ~12 seconds.
 */
const INITIAL_PRE_KEY_BATCH_SIZE = 3;

/**
 * Pool size for pre-generated ECDH P-256 key pairs.
 * These are used by initAlice (ratchet DH step) and createHandshake (Bob's DH key).
 * Each generateKey takes ~600ms on Firefox, so pre-generating avoids blocking
 * the handshake critical path when multiple peers connect simultaneously.
 */
const DH_KEY_PAIR_POOL_TARGET = 4;

export class MessageProtocol {
  private cryptoManager: CryptoManager;
  private cipher: MessageCipher;
  private myPeerId: string;
  private _signingKeyPair: KeyPair | null = null;

  /** Per-peer ratchet state (active sessions) */
  private ratchetStates = new Map<string, RatchetState>();

  /** Pre-generated ratchet DH key pair (used as Bob in handshake) */
  private ratchetDHKeyPair: CryptoKeyPair | null = null;

  /** Pool of pre-generated ECDH P-256 key pairs for instant use in handshakes.
   *  Avoids ~600ms Firefox P-256 generateKey on the critical path. */
  private dhKeyPairPool: CryptoKeyPair[] = [];
  private dhKeyPairPoolRefillInFlight = false;

  /** Legacy shared secrets (fallback for old peers) */
  private sharedSecrets = new Map<string, CryptoKey>();

  /** Per-peer ECDSA signing public keys (for message signature verification) */
  private signingPublicKeys = new Map<string, CryptoKey>();

  /** Cached peer pre-key bundles (public only) */
  private peerPreKeyBundles = new Map<string, PreKeyBundle>();

  /** Local signed pre-key + one-time pre-keys (includes private key material) */
  private localSignedPreKey: LocalSignedPreKeyRuntimeRecord | null = null;
  private localOneTimePreKeys = new Map<number, LocalPreKeyRuntimeRecord>();
  private nextOneTimePreKeyId = 1;

  /**
   * Recently consumed one-time pre-keys, retained briefly so that a retransmitted
   * pre-key session-init (e.g. the first message of a DM resent after a crash that
   * landed between decrypt and message-persist) can be decrypted idempotently
   * instead of being hard-rejected and dropped. Bounded FIFO; keyed by keyId. */
  private consumedOneTimePreKeys = new Map<number, LocalPreKeyRuntimeRecord>();
  private static readonly CONSUMED_PRE_KEY_RETENTION = 32;

  /** Persistence backend (optional) */
  private persistence: RatchetPersistence | null = null;
  private preKeyReady: Promise<void> | null = null;

  /** Get a peer's ECDSA signing public key (for auth verification) */
  getSigningPublicKey(peerId: string): CryptoKey | undefined {
    return this.signingPublicKeys.get(peerId);
  }

  async signData(data: string): Promise<string> {
    if (!this._signingKeyPair) {
      throw new Error('MessageProtocol not initialized with signing keys');
    }
    return this.cipher.sign(data, this._signingKeyPair.privateKey);
  }

  async verifyData(data: string, signature: string, peerId: string): Promise<boolean> {
    const signingKey = this.signingPublicKeys.get(peerId);
    if (!signingKey) return false;
    return this.cipher.verify(data, signature, signingKey);
  }

  constructor(cryptoManager: CryptoManager, myPeerId: string) {
    this.cryptoManager = cryptoManager;
    this.cipher = new MessageCipher();
    this.myPeerId = myPeerId;
  }

  async init(signingKeyPair: KeyPair): Promise<void> {
    this._signingKeyPair = signingKeyPair;
    // Pre-generate a DH key pair for ratchet init (Bob's role)
    this.ratchetDHKeyPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
    await this.ensureLocalPreKeyMaterial();
    // Start filling the DH key pair pool in the background
    this.scheduleDHKeyPairPoolRefill();
  }

  /**
   * Take a pre-generated DH key pair from the pool, or generate one on-demand.
   * Triggers background refill when pool runs low.
   */
  private async takeDHKeyPair(): Promise<CryptoKeyPair> {
    const pooled = this.dhKeyPairPool.shift();
    if (this.dhKeyPairPool.length < 2) {
      this.scheduleDHKeyPairPoolRefill();
    }
    if (pooled) return pooled;
    // Pool empty — generate on demand (slow path, ~600ms Firefox)
    return crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
  }

  /**
   * Refill the DH key pair pool in the background with event loop yields
   * between each generation to avoid blocking the UI.
   */
  private scheduleDHKeyPairPoolRefill(): void {
    if (this.dhKeyPairPoolRefillInFlight) return;
    if (this.dhKeyPairPool.length >= DH_KEY_PAIR_POOL_TARGET) return;
    this.dhKeyPairPoolRefillInFlight = true;

    const fillOne = async () => {
      while (this.dhKeyPairPool.length < DH_KEY_PAIR_POOL_TARGET) {
        await new Promise<void>(r => setTimeout(r, 0)); // yield
        const kp = await crypto.subtle.generateKey(
          { name: 'ECDH', namedCurve: 'P-256' },
          true,
          ['deriveBits'],
        );
        this.dhKeyPairPool.push(kp);
      }
      this.dhKeyPairPoolRefillInFlight = false;
    };

    fillOne().catch(() => { this.dhKeyPairPoolRefillInFlight = false; });
  }

  setPersistence(persistence: RatchetPersistence): void {
    this.persistence = persistence;
    // If init already generated local pre-keys before persistence was wired,
    // persist them now so restarts can consume one-time keys correctly.
    void this.persistLocalPreKeyState();
  }

  async createHandshake(): Promise<HandshakeData> {
    const keyPair = await this.cryptoManager.getKeyPair();
    const publicKey = await this.cryptoManager.exportPublicKey(keyPair.publicKey);

    let ratchetDHPublicKey: string | undefined;
    // Use a key pair from the pool if the prior one was consumed (Bob role).
    // This avoids ~600ms of Firefox P-256 generateKey on the handshake path.
    if (!this.ratchetDHKeyPair) {
      this.ratchetDHKeyPair = await this.takeDHKeyPair();
    }
    const ratchetPubRaw = await crypto.subtle.exportKey('raw', this.ratchetDHKeyPair.publicKey);
    ratchetDHPublicKey = arrayBufferToBase64(ratchetPubRaw);

    let signingPublicKey: string | undefined;
    if (this._signingKeyPair) {
      signingPublicKey = await this.cryptoManager.exportPublicKey(this._signingKeyPair.publicKey);
    }

    return {
      publicKey,
      peerId: this.myPeerId,
      ratchetDHPublicKey,
      protocolVersion: 2,
      signingPublicKey,
      preKeySupport: true,
    };
  }

  async processHandshake(peerId: string, handshake: HandshakeData): Promise<void> {
    const peerPublicKey = await this.cryptoManager.importPublicKey(handshake.publicKey);

    // Store peer's ECDSA signing public key for message signature verification
    if (handshake.signingPublicKey) {
      try {
        const signingKey = await this.cryptoManager.importSigningPublicKey(handshake.signingPublicKey);
        this.signingPublicKeys.set(peerId, signingKey);
      } catch (e) {
        console.warn(`[MessageProtocol] Failed to import signing key for ${peerId.slice(0, 8)}:`, e);
      }
    }

    // If peer supports ratchet protocol
    if (handshake.protocolVersion === 2 && handshake.ratchetDHPublicKey) {
      // Check if we already have ratchet state (persisted or in-memory)
      if (this.ratchetStates.has(peerId)) return;

      // Try restoring from persistence
      if (this.persistence) {
        const saved = await this.persistence.load(peerId);
        if (saved) {
          try {
            this.ratchetStates.set(peerId, await deserializeRatchetState(saved));
            return;
          } catch (e) {
            console.warn(`[Ratchet] Failed to restore state for ${peerId.slice(0, 8)}, re-initializing:`, e);
          }
        }
      }

      // Determine role: lower peerId is Alice (initiator)
      const isAlice = this.myPeerId < peerId;

      // Derive raw ECDH bytes ONCE — used for both ratchet init AND legacy fallback.
      // This saves ~600ms on Firefox P-256 by eliminating the duplicate deriveBits call
      // that was previously done separately in cryptoManager.deriveSharedSecret().
      const myKeyPair = await this.cryptoManager.getKeyPair();
      const rawEcdhBytes = await crypto.subtle.deriveBits(
        { name: 'ECDH', public: peerPublicKey },
        myKeyPair.privateKey,
        256,
      );

      // Derive legacy AES-GCM shared secret from the same raw ECDH bytes (for v1 fallback)
      const legacySecret = await this.cryptoManager.deriveSharedSecretFromRawBytes(
        rawEcdhBytes,
        this.myPeerId,
        peerId,
      );
      this.sharedSecrets.set(peerId, legacySecret);

      // Use the same raw bytes as the ratchet initial secret
      const initialSecret = rawEcdhBytes;

      // Import peer's ratchet DH public key
      const peerRatchetDH = await crypto.subtle.importKey(
        'raw',
        base64ToArrayBuffer(handshake.ratchetDHPublicKey),
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        [],
      );

      let state: RatchetState;
      if (isAlice) {
        // Use a pre-generated key pair from the pool to avoid ~600ms Firefox P-256
        // generateKey on the critical handshake path.
        const preGenDH = await this.takeDHKeyPair();
        state = await DoubleRatchet.initAlice(initialSecret, peerRatchetDH, preGenDH);
      } else {
        state = await DoubleRatchet.initBob(initialSecret, this.ratchetDHKeyPair!);
        // Mark the key pair as consumed — take a replacement from the pool
        // so the next createHandshake() doesn't block on generateKey.
        this.ratchetDHKeyPair = null;
      }

      this.ratchetStates.set(peerId, state);
      await this.persistState(peerId);
    } else {
      // v1 peer (no ratchet support) — derive legacy shared secret only
      const sharedSecret = await this.cryptoManager.deriveSharedSecret(
        peerPublicKey,
        undefined,
        this.myPeerId,
        peerId,
      );
      this.sharedSecrets.set(peerId, sharedSecret);
    }
  }

  async createPreKeyBundle(): Promise<PreKeyBundle> {
    await this.ensureLocalPreKeyMaterial();
    const changed = await this.applyLocalPreKeyLifecyclePolicy();
    if (changed) {
      await this.persistLocalPreKeyState();
    }
    return this.snapshotLocalPreKeyBundle();
  }

  async storePeerPreKeyBundle(peerId: string, bundle: PreKeyBundle): Promise<boolean> {
    const sanitized = await this.sanitizeAndVerifyPeerPreKeyBundle(peerId, bundle, 'network');
    if (!sanitized) return false;

    this.peerPreKeyBundles.set(peerId, sanitized);
    await this.persistPeerPreKeyBundle(peerId, sanitized);
    return true;
  }

  async getPeerPreKeyBundle(peerId: string): Promise<PreKeyBundle | null> {
    const cached = this.peerPreKeyBundles.get(peerId);
    if (cached) {
      const normalized = this.normalizePeerPreKeyBundle(cached);
      if (!normalized) {
        await this.clearPeerPreKeyBundle(peerId);
        return null;
      }

      if (this.hasPeerBundleChanged(cached, normalized)) {
        this.peerPreKeyBundles.set(peerId, normalized);
        await this.persistPeerPreKeyBundle(peerId, normalized);
      }

      return normalized;
    }

    if (!this.persistence?.loadPreKeyBundle) return null;

    try {
      const loaded = await this.persistence.loadPreKeyBundle(peerId);
      if (!loaded) return null;

      // Persisted bundles were already whole-bundle-verified at the network trust
      // boundary when first stored; the persisted one-time set may be a
      // locally-consumed subset whose bundleSignature no longer matches, so trust
      // the persisted one-time keys here (the signed pre-key signature is still
      // re-verified). See the 'persistence' branch in sanitizeAndVerifyPeerPreKeyBundle.
      const sanitized = await this.sanitizeAndVerifyPeerPreKeyBundle(peerId, loaded, 'persistence');
      if (!sanitized) {
        if (this.persistence?.deletePreKeyBundle) {
          try {
            await this.persistence.deletePreKeyBundle(peerId);
          } catch (deleteError) {
            console.warn(`[PreKey] Failed to delete stale peer bundle for ${peerId.slice(0, 8)}:`, deleteError);
          }
        }
        return null;
      }

      this.peerPreKeyBundles.set(peerId, sanitized);
      if (this.hasPeerBundleChanged(loaded, sanitized)) {
        await this.persistPeerPreKeyBundle(peerId, sanitized);
      }
      return sanitized;
    } catch (e) {
      console.warn(`[PreKey] Failed to load peer bundle for ${peerId.slice(0, 8)}:`, e);
      return null;
    }
  }

  async clearPeerPreKeyBundle(peerId: string): Promise<void> {
    this.peerPreKeyBundles.delete(peerId);
    if (!this.persistence?.deletePreKeyBundle) return;
    try {
      await this.persistence.deletePreKeyBundle(peerId);
    } catch (e) {
      console.warn(`[PreKey] Failed to delete peer bundle for ${peerId.slice(0, 8)}:`, e);
    }
  }

  async encryptMessage(
    peerId: string,
    content: string,
    type: 'text' | 'file' | 'system' | 'handshake' = 'text',
    metadata?: EnvelopeMetadata,
  ): Promise<MessageEnvelope> {
    const signature = this._signingKeyPair
      ? await this.cipher.sign(content, this._signingKeyPair.privateKey)
      : '';

    // Prefer ratchet when the sending chain is ready.
    // Bob-side handshake states start with sendChainKey = null until the first receive.
    const state = this.ratchetStates.get(peerId);
    if (state?.sendChainKey) {
      const ratchet = await DoubleRatchet.encrypt(state, content);
      await this.persistState(peerId);
      return {
        id: this.generateMessageId(),
        timestamp: Date.now(),
        sender: this.myPeerId,
        type,
        ratchet,
        signature,
        protocolVersion: 2,
        metadata,
      };
    }

    // Fallback: legacy static shared secret
    const sharedSecret = this.sharedSecrets.get(peerId);
    if (sharedSecret) {
      const encrypted = await this.cipher.encrypt(content, sharedSecret);
      return {
        id: this.generateMessageId(),
        timestamp: Date.now(),
        sender: this.myPeerId,
        type,
        encrypted,
        signature,
        protocolVersion: 1,
        metadata,
      };
    }

    // No shared secret and no ratchet: try pre-key bootstrap from cached bundle.
    const bootstrapped = await this.encryptWithPreKeyBootstrap(peerId, content, type, signature, metadata);
    if (bootstrapped) return bootstrapped;

    throw new Error(`No shared secret with peer ${peerId.slice(0, 8)}`);
  }

  async decryptMessage(peerId: string, envelope: MessageEnvelope, peerPublicKey: CryptoKey): Promise<string | null> {
    // Pre-key session init (protocol v3)
    if ((envelope as PreKeySessionEnvelope).protocolVersion === 3 && (envelope as PreKeySessionEnvelope).sessionInit) {
      return this.decryptPreKeySessionInit(peerId, envelope as PreKeySessionEnvelope, peerPublicKey);
    }

    // Ratchet envelope (v2)
    if (envelope.protocolVersion === 2 && 'ratchet' in envelope) {
      let state = this.ratchetStates.get(peerId);

      // Try restoring from persistence if not in memory
      if (!state && this.persistence) {
        const saved = await this.persistence.load(peerId);
        if (saved) {
          try {
            state = await deserializeRatchetState(saved);
            this.ratchetStates.set(peerId, state);
          } catch (e) {
            console.warn(`[Ratchet] Failed to restore state for ${peerId.slice(0, 8)}:`, e);
          }
        }
      }

      if (!state) {
        throw new Error(`No ratchet state with peer ${peerId.slice(0, 8)}`);
      }

      const content = await DoubleRatchet.decrypt(state, envelope.ratchet);
      await this.persistState(peerId);

      // Verify ECDSA signature (use dedicated signing key if known)
      const signingKey = this.signingPublicKeys.get(peerId) ?? peerPublicKey;
      const isValid = await this.cipher.verify(content, envelope.signature, signingKey);
      if (!isValid) return null;

      return content;
    }

    // Legacy v1
    if (!('encrypted' in envelope)) {
      throw new Error('Unsupported envelope format');
    }

    const sharedSecret = this.sharedSecrets.get(peerId);
    if (!sharedSecret) throw new Error(`No shared secret with peer ${peerId.slice(0, 8)}`);

    const content = await this.cipher.decrypt(envelope.encrypted, sharedSecret);

    // Verify ECDSA signature (use dedicated signing key if known)
    const signingKey = this.signingPublicKeys.get(peerId) ?? peerPublicKey;
    const isValid = await this.cipher.verify(content, envelope.signature, signingKey);
    if (!isValid) return null;

    return content;
  }

  hasSharedSecret(peerId: string): boolean {
    return this.ratchetStates.has(peerId) || this.sharedSecrets.has(peerId);
  }

  hasRatchetState(peerId: string): boolean {
    return this.ratchetStates.has(peerId);
  }

  clearSharedSecret(peerId: string): void {
    this.sharedSecrets.delete(peerId);
    // Keep ratchet state — it survives reconnections
  }

  async clearRatchetState(peerId: string): Promise<void> {
    this.ratchetStates.delete(peerId);
    if (this.persistence) {
      await this.persistence.delete(peerId);
    }
  }

  clearAllSecrets(): void {
    this.sharedSecrets.clear();
  }

  /** Restore ratchet state from persistence for a peer */
  async restoreRatchetState(peerId: string): Promise<boolean> {
    if (!this.persistence) return false;
    const saved = await this.persistence.load(peerId);
    if (!saved) return false;

    try {
      this.ratchetStates.set(peerId, await deserializeRatchetState(saved));
      return true;
    } catch (e) {
      console.warn(`[Ratchet] Failed to restore state for ${peerId.slice(0, 8)}:`, e);
      return false;
    }
  }

  /** Persist the ratchet state for a peer */
  private async persistState(peerId: string): Promise<void> {
    if (!this.persistence) return;
    const state = this.ratchetStates.get(peerId);
    if (!state) return;

    try {
      const serialized = await serializeRatchetState(state);
      await this.persistence.save(peerId, serialized);
    } catch (e) {
      console.warn(`[Ratchet] Failed to persist state for ${peerId.slice(0, 8)}:`, e);
    }
  }

  private async encryptWithPreKeyBootstrap(
    peerId: string,
    content: string,
    type: 'text' | 'file' | 'system' | 'handshake',
    signature: string,
    metadata?: EnvelopeMetadata,
  ): Promise<PreKeySessionEnvelope | null> {
    const bundle = await this.getPeerPreKeyBundle(peerId);
    if (!bundle) return null;

    const oneTimeKey = bundle.oneTimePreKeys[0];
    const selectedType: PreKeyType = oneTimeKey ? 'one-time' : 'signed';
    const selectedKeyId = oneTimeKey?.keyId ?? bundle.signedPreKey.keyId;
    const selectedPublic = oneTimeKey?.publicKey ?? bundle.signedPreKey.publicKey;

    if (!selectedPublic) return null;
    if (!oneTimeKey) {
      console.warn(`[PreKey] One-time pre-keys exhausted for ${peerId.slice(0, 8)}; falling back to signed pre-key`);
    }
    if (!oneTimeKey && bundle.signedPreKey.expiresAt <= Date.now()) {
      return null;
    }

    const selectedPublicKey = await this.importEcdhPublicKey(selectedPublic);
    const senderEphemeral = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );

    const initialSecret = await crypto.subtle.deriveBits(
      { name: 'ECDH', public: selectedPublicKey },
      senderEphemeral.privateKey,
      256,
    );

    const state = await DoubleRatchet.initAlice(initialSecret, selectedPublicKey);
    const ratchet = await DoubleRatchet.encrypt(state, content);
    this.ratchetStates.set(peerId, state);
    await this.persistState(peerId);

    const senderEphemeralPublicKey = await this.exportEcdhPublicKey(senderEphemeral.publicKey);

    if (oneTimeKey) {
      // PROTO-CRYPTO-07: locally consuming a one-time pre-key reshapes the set we
      // received, so the sender's whole-bundle signature (computed over the
      // *received* one-time set) no longer matches. A receiver cannot re-sign
      // (it has no access to the sender's private key), so strip the now-stale
      // bundleSignature. The remaining one-time keys were already verified at
      // receipt and persisted via the trusted 'persistence' reload path; leaving
      // a stale signature would (correctly, but wrongly here) be treated as
      // tampering and drop the remaining one-time keys on reload.
      const { bundleSignature: _staleSig, ...rest } = bundle;
      const consumedBundle: PreKeyBundle = {
        ...rest,
        oneTimePreKeys: bundle.oneTimePreKeys.slice(1),
      };
      const normalized = this.normalizePeerPreKeyBundle(consumedBundle);
      if (normalized) {
        this.peerPreKeyBundles.set(peerId, normalized);
        await this.persistPeerPreKeyBundle(peerId, normalized, 'consumed peer bundle');
      } else {
        await this.clearPeerPreKeyBundle(peerId);
      }
    }

    return {
      id: this.generateMessageId(),
      timestamp: Date.now(),
      sender: this.myPeerId,
      type,
      ratchet,
      signature,
      protocolVersion: 3,
      sessionInit: {
        type: 'pre-key-session-init',
        bundleVersion: PRE_KEY_BUNDLE_VERSION,
        selectedPreKeyId: selectedKeyId,
        selectedPreKeyType: selectedType,
        senderEphemeralPublicKey,
        createdAt: Date.now(),
      },
      metadata,
    };
  }

  private async decryptPreKeySessionInit(
    peerId: string,
    envelope: PreKeySessionEnvelope,
    peerPublicKey: CryptoKey,
  ): Promise<string | null> {
    await this.ensureLocalPreKeyMaterial();

    const init = envelope.sessionInit;
    if (!init || init.type !== 'pre-key-session-init') {
      throw new Error('Invalid pre-key session-init payload');
    }

    // Idempotent re-handling: a session-init for an existing ratchet is almost always a
    // retransmit of the conversation's first message (e.g. resent after a crash that landed
    // between decrypt and message-persist). Re-derive the same Bob session from the envelope's
    // ephemeral key + the (possibly already-consumed) local pre-key, decrypt, verify, and return
    // the content WITHOUT mutating durable state. Message-id dedup at the caller prevents the
    // re-decrypted content from being applied twice. We never throw here, since the caller treats
    // a throw as a fatal decrypt failure and clears the ratchet — which would make the very first
    // (least-redundant) message of a new DM permanently undecryptable.
    if (this.ratchetStates.has(peerId)) {
      const replayKey = this.resolveLocalPreKeyForReplay(init.selectedPreKeyType, init.selectedPreKeyId);
      if (!replayKey) {
        console.warn(`[PreKey] Duplicate session-init from ${peerId.slice(0, 8)}; pre-key no longer available, ignoring.`);
        return null;
      }
      try {
        return await this.deriveAndDecryptPreKeySessionInit(peerId, envelope, replayKey, peerPublicKey);
      } catch (e) {
        console.warn(`[PreKey] Duplicate session-init from ${peerId.slice(0, 8)} could not be re-decrypted; ignoring.`, e);
        return null;
      }
    }

    const localPreKey = this.resolveLocalPreKey(init.selectedPreKeyType, init.selectedPreKeyId);
    if (!localPreKey) {
      throw new Error(`Pre-key ${init.selectedPreKeyType}:${init.selectedPreKeyId} unavailable`);
    }

    const senderEphemeral = await this.importEcdhPublicKey(init.senderEphemeralPublicKey);
    const initialSecret = await crypto.subtle.deriveBits(
      { name: 'ECDH', public: senderEphemeral },
      localPreKey.privateKey,
      256,
    );

    const state = await DoubleRatchet.initBob(initialSecret, {
      publicKey: localPreKey.publicKey,
      privateKey: localPreKey.privateKey,
    });

    const content = await DoubleRatchet.decrypt(state, envelope.ratchet);

    // Verify signature before mutating durable state.
    const signingKey = this.signingPublicKeys.get(peerId) ?? peerPublicKey;
    const isValid = await this.cipher.verify(content, envelope.signature, signingKey);
    if (!isValid) return null;

    this.ratchetStates.set(peerId, state);
    await this.persistState(peerId);

    let localStateChanged = false;
    if (init.selectedPreKeyType === 'one-time') {
      this.retainConsumedOneTimePreKey(localPreKey);
      this.localOneTimePreKeys.delete(init.selectedPreKeyId);
      localStateChanged = true;
    }

    if (await this.applyLocalPreKeyLifecyclePolicy()) {
      localStateChanged = true;
    }

    if (localStateChanged) {
      await this.persistLocalPreKeyState();
    }

    return content;
  }

  private resolveLocalPreKey(type: PreKeyType, keyId: number): LocalPreKeyRuntimeRecord | null {
    if (type === 'signed') {
      if (!this.localSignedPreKey || this.localSignedPreKey.keyId !== keyId) return null;
      return this.localSignedPreKey;
    }
    return this.localOneTimePreKeys.get(keyId) ?? null;
  }

  /**
   * Resolve the local pre-key for re-deriving a duplicate session-init. Unlike
   * resolveLocalPreKey, this also falls back to recently consumed one-time pre-keys so a
   * retransmitted first message can still be decrypted after the key was deleted on first use.
   */
  private resolveLocalPreKeyForReplay(type: PreKeyType, keyId: number): LocalPreKeyRuntimeRecord | null {
    const live = this.resolveLocalPreKey(type, keyId);
    if (live) return live;
    if (type === 'one-time') return this.consumedOneTimePreKeys.get(keyId) ?? null;
    return null;
  }

  /** Retain a just-consumed one-time pre-key in a bounded FIFO for idempotent replay. */
  private retainConsumedOneTimePreKey(record: LocalPreKeyRuntimeRecord): void {
    this.consumedOneTimePreKeys.delete(record.keyId);
    this.consumedOneTimePreKeys.set(record.keyId, record);
    while (this.consumedOneTimePreKeys.size > MessageProtocol.CONSUMED_PRE_KEY_RETENTION) {
      const oldest = this.consumedOneTimePreKeys.keys().next().value;
      if (oldest === undefined) break;
      this.consumedOneTimePreKeys.delete(oldest);
    }
  }

  /**
   * Derive Bob's session from a pre-key session-init and decrypt the first message, returning the
   * verified plaintext WITHOUT mutating durable ratchet/pre-key state. Used for idempotent replay.
   */
  private async deriveAndDecryptPreKeySessionInit(
    peerId: string,
    envelope: PreKeySessionEnvelope,
    localPreKey: LocalPreKeyRuntimeRecord,
    peerPublicKey: CryptoKey,
  ): Promise<string | null> {
    const init = envelope.sessionInit;
    if (!init || init.type !== 'pre-key-session-init') {
      throw new Error('Invalid pre-key session-init payload');
    }

    const senderEphemeral = await this.importEcdhPublicKey(init.senderEphemeralPublicKey);
    const initialSecret = await crypto.subtle.deriveBits(
      { name: 'ECDH', public: senderEphemeral },
      localPreKey.privateKey,
      256,
    );

    const state = await DoubleRatchet.initBob(initialSecret, {
      publicKey: localPreKey.publicKey,
      privateKey: localPreKey.privateKey,
    });

    const content = await DoubleRatchet.decrypt(state, envelope.ratchet);

    const signingKey = this.signingPublicKeys.get(peerId) ?? peerPublicKey;
    const isValid = await this.cipher.verify(content, envelope.signature, signingKey);
    if (!isValid) return null;

    return content;
  }

  private async ensureLocalPreKeyMaterial(): Promise<void> {
    if (this.preKeyReady) {
      await this.preKeyReady;
      return;
    }

    this.preKeyReady = (async () => {
      let restored = false;

      // Try restore persisted local state first.
      if (this.persistence?.loadLocalPreKeyState) {
        try {
          const persisted = await this.persistence.loadLocalPreKeyState(this.myPeerId);
          if (persisted) {
            await this.loadLocalPreKeyState(persisted);
            restored = true;
          }
        } catch (e) {
          console.warn('[PreKey] Failed to load local pre-key state:', e);
        }
      }

      if (!restored) {
        await this.generateFreshLocalPreKeys();
      }

      const changed = await this.applyLocalPreKeyLifecyclePolicy();
      if (!restored || changed) {
        await this.persistLocalPreKeyState();
      }
    })();

    await this.preKeyReady;
  }

  private async loadLocalPreKeyState(state: PersistedLocalPreKeyState): Promise<void> {
    this.localSignedPreKey = {
      keyId: state.signedPreKey.keyId,
      createdAt: state.signedPreKey.createdAt,
      expiresAt: state.signedPreKey.expiresAt,
      signature: state.signedPreKey.signature,
      publicKey: await this.importEcdhPublicKey(state.signedPreKey.publicKey),
      privateKey: await this.importEcdhPrivateKey(state.signedPreKey.privateKey),
    };

    this.localOneTimePreKeys.clear();
    for (const key of state.oneTimePreKeys) {
      this.localOneTimePreKeys.set(key.keyId, {
        keyId: key.keyId,
        createdAt: key.createdAt,
        publicKey: await this.importEcdhPublicKey(key.publicKey),
        privateKey: await this.importEcdhPrivateKey(key.privateKey),
      });
    }

    this.nextOneTimePreKeyId = Math.max(
      state.nextOneTimePreKeyId,
      ...Array.from(this.localOneTimePreKeys.keys(), (id) => id + 1),
      1,
    );
  }

  private async generateFreshLocalPreKeys(): Promise<void> {
    if (!this._signingKeyPair) throw new Error('MessageProtocol not initialized with signing keys');

    const now = Date.now();
    const signedPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
    const signedPub = await this.exportEcdhPublicKey(signedPair.publicKey);

    this.localSignedPreKey = {
      keyId: now,
      publicKey: signedPair.publicKey,
      privateKey: signedPair.privateKey,
      createdAt: now,
      expiresAt: now + PRE_KEY_POLICY.signedPreKeyTtlMs,
      signature: await this.cipher.sign(signedPub, this._signingKeyPair.privateKey),
    };

    this.localOneTimePreKeys.clear();
    this.nextOneTimePreKeyId = 1;
    // Generate a small initial batch synchronously, then schedule the rest
    // to avoid blocking the UI thread (~600ms per key on Firefox P-256).
    const initialCount = Math.min(INITIAL_PRE_KEY_BATCH_SIZE, PRE_KEY_POLICY.targetOneTimePreKeys);
    await this.generateMoreOneTimePreKeys(initialCount);

    const remaining = PRE_KEY_POLICY.targetOneTimePreKeys - initialCount;
    if (remaining > 0) {
      this.scheduleBackgroundPreKeyGeneration(remaining);
    }
  }

  private async rotateLocalSignedPreKey(now = Date.now()): Promise<void> {
    if (!this._signingKeyPair) throw new Error('MessageProtocol not initialized with signing keys');

    const signedPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
    const signedPub = await this.exportEcdhPublicKey(signedPair.publicKey);

    this.localSignedPreKey = {
      keyId: Math.max(now, (this.localSignedPreKey?.keyId ?? 0) + 1),
      publicKey: signedPair.publicKey,
      privateKey: signedPair.privateKey,
      createdAt: now,
      expiresAt: now + PRE_KEY_POLICY.signedPreKeyTtlMs,
      signature: await this.cipher.sign(signedPub, this._signingKeyPair.privateKey),
    };
  }

  private async applyLocalPreKeyLifecyclePolicy(now = Date.now()): Promise<boolean> {
    const signedDecision = decideSignedPreKeyLifecycle(this.localSignedPreKey, {
      now,
      refreshWindowMs: PRE_KEY_POLICY.signedPreKeyRefreshWindowMs,
    });

    if (signedDecision.regenerateAll) {
      await this.generateFreshLocalPreKeys();
      return true;
    }

    let changed = false;

    if (signedDecision.rotateSignedPreKey) {
      await this.rotateLocalSignedPreKey(now);
      changed = true;
    }

    const oneTimePlan = planLocalOneTimePreKeyLifecycle(this.localOneTimePreKeys.values(), {
      now,
      maxAgeMs: PRE_KEY_POLICY.maxOneTimePreKeyAgeMs,
      targetCount: PRE_KEY_POLICY.targetOneTimePreKeys,
      lowWatermark: PRE_KEY_POLICY.lowWatermarkOneTimePreKeys,
    });

    if (oneTimePlan.staleKeyIds.length > 0) {
      for (const keyId of oneTimePlan.staleKeyIds) {
        this.localOneTimePreKeys.delete(keyId);
      }
      changed = true;
    }

    if (oneTimePlan.replenishCount > 0) {
      if (oneTimePlan.replenishCount <= INITIAL_PRE_KEY_BATCH_SIZE) {
        // Small replenish: generate inline
        await this.generateMoreOneTimePreKeys(oneTimePlan.replenishCount);
        changed = true;
      } else {
        // Large replenish: generate a small batch inline, rest in background
        const inline = INITIAL_PRE_KEY_BATCH_SIZE;
        await this.generateMoreOneTimePreKeys(inline);
        changed = true;
        this.scheduleBackgroundPreKeyGeneration(oneTimePlan.replenishCount - inline);
      }
    }

    return changed;
  }

  private async generateMoreOneTimePreKeys(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const keyId = this.nextOneTimePreKeyId++;
      const pair = await crypto.subtle.generateKey(
        { name: 'ECDH', namedCurve: 'P-256' },
        true,
        ['deriveBits'],
      );
      this.localOneTimePreKeys.set(keyId, {
        keyId,
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
        createdAt: Date.now(),
      });
    }
  }

  /** Track background pre-key generation so we don't schedule it twice */
  private backgroundPreKeyGenPromise: Promise<void> | null = null;

  /**
   * Generate additional one-time pre-keys in the background, yielding to the
   * event loop between each key so the UI stays responsive. Persists the
   * updated local state once all keys are generated.
   */
  private scheduleBackgroundPreKeyGeneration(count: number): void {
    if (this.backgroundPreKeyGenPromise) return; // already scheduled

    this.backgroundPreKeyGenPromise = (async () => {
      const _yieldToEventLoop = () => new Promise<void>((r) => setTimeout(r, 0));
      try {
        for (let i = 0; i < count; i++) {
          await _yieldToEventLoop();
          const keyId = this.nextOneTimePreKeyId++;
          const pair = await crypto.subtle.generateKey(
            { name: 'ECDH', namedCurve: 'P-256' },
            true,
            ['deriveBits'],
          );
          this.localOneTimePreKeys.set(keyId, {
            keyId,
            publicKey: pair.publicKey,
            privateKey: pair.privateKey,
            createdAt: Date.now(),
          });
        }
        // Persist the updated state now that all keys are generated
        await this.persistLocalPreKeyState();
      } catch (e) {
        console.warn('[PreKey] Background pre-key generation failed:', e);
      } finally {
        this.backgroundPreKeyGenPromise = null;
      }
    })();
  }

  private async snapshotLocalPreKeyBundle(): Promise<PreKeyBundle> {
    if (!this.localSignedPreKey || !this._signingKeyPair) {
      throw new Error('Local pre-key state unavailable');
    }

    const oneTimePreKeys = await Promise.all(
      Array.from(this.localOneTimePreKeys.values())
        .sort((a, b) => a.keyId - b.keyId)
        .map(async (record) => ({
          keyId: record.keyId,
          publicKey: await this.exportEcdhPublicKey(record.publicKey),
          createdAt: record.createdAt,
        })),
    );

    const bundle: PreKeyBundle = {
      version: PRE_KEY_BUNDLE_VERSION,
      peerId: this.myPeerId,
      generatedAt: Date.now(),
      signingPublicKey: await this.cryptoManager.exportPublicKey(this._signingKeyPair.publicKey),
      signedPreKey: {
        keyId: this.localSignedPreKey.keyId,
        publicKey: await this.exportEcdhPublicKey(this.localSignedPreKey.publicKey),
        signature: this.localSignedPreKey.signature,
        createdAt: this.localSignedPreKey.createdAt,
        expiresAt: this.localSignedPreKey.expiresAt,
      },
      oneTimePreKeys,
    };

    // PROTO-CRYPTO-07: sign the WHOLE bundle with the identity ECDSA key. The
    // per-OTK entries have no signature of their own, so without this an
    // untrusted relay could swap or inject one-time pre-keys while
    // signingPublicKey/signedPreKey still verify.
    bundle.bundleSignature = await this.cipher.sign(
      serializePreKeyBundleForSigning(bundle),
      this._signingKeyPair.privateKey,
    );

    return bundle;
  }

  private async persistLocalPreKeyState(): Promise<void> {
    if (!this.persistence?.saveLocalPreKeyState || !this.localSignedPreKey) return;

    try {
      const state: PersistedLocalPreKeyState = {
        version: PRE_KEY_BUNDLE_VERSION,
        generatedAt: Date.now(),
        signedPreKey: {
          keyId: this.localSignedPreKey.keyId,
          publicKey: await this.exportEcdhPublicKey(this.localSignedPreKey.publicKey),
          privateKey: await this.exportEcdhPrivateKey(this.localSignedPreKey.privateKey),
          signature: this.localSignedPreKey.signature,
          createdAt: this.localSignedPreKey.createdAt,
          expiresAt: this.localSignedPreKey.expiresAt,
        },
        oneTimePreKeys: await Promise.all(
          Array.from(this.localOneTimePreKeys.values())
            .sort((a, b) => a.keyId - b.keyId)
            .map(async (record) => ({
              keyId: record.keyId,
              publicKey: await this.exportEcdhPublicKey(record.publicKey),
              privateKey: await this.exportEcdhPrivateKey(record.privateKey),
              createdAt: record.createdAt,
            })),
        ),
        nextOneTimePreKeyId: this.nextOneTimePreKeyId,
      };

      await this.persistence.saveLocalPreKeyState(this.myPeerId, state);
    } catch (e) {
      console.warn('[PreKey] Failed to persist local pre-key state:', e);
    }
  }

  private async persistPeerPreKeyBundle(
    peerId: string,
    bundle: PreKeyBundle,
    context: string = 'peer bundle',
  ): Promise<void> {
    if (!this.persistence?.savePreKeyBundle) return;

    try {
      await this.persistence.savePreKeyBundle(peerId, bundle);
    } catch (e) {
      console.warn(`[PreKey] Failed to persist ${context} for ${peerId.slice(0, 8)}:`, e);
    }
  }

  private normalizePeerPreKeyBundle(bundle: PreKeyBundle, now = Date.now()): PreKeyBundle | null {
    return normalizePeerPreKeyBundlePolicy(bundle, {
      now,
      expectedVersion: PRE_KEY_BUNDLE_VERSION,
      maxBundleAgeMs: PRE_KEY_POLICY.maxPeerBundleAgeMs,
      maxOneTimePreKeyAgeMs: PRE_KEY_POLICY.maxOneTimePreKeyAgeMs,
    });
  }

  private hasPeerBundleChanged(before: PreKeyBundle, after: PreKeyBundle): boolean {
    return hasPeerPreKeyBundleChanged(before, after);
  }

  /**
   * @param source 'network' for a bundle freshly received over the wire (the
   *   trust boundary — the whole-bundle signature is required and the one-time
   *   pre-keys are dropped if it is missing or fails verification), 'persistence'
   *   for our own previously-verified-then-locally-consumed bundle reloaded from
   *   storage (the one-time set is a trusted subset whose whole-bundle signature
   *   has been deliberately stripped, so only the signed pre-key is re-verified).
   */
  private async sanitizeAndVerifyPeerPreKeyBundle(
    peerId: string,
    bundle: PreKeyBundle,
    source: 'network' | 'persistence' = 'network',
  ): Promise<PreKeyBundle | null> {
    const normalized = this.normalizePeerPreKeyBundle(bundle);
    if (!normalized) return null;
    if (normalized.peerId !== peerId) return null;

    try {
      const signingKey = await this.cryptoManager.importSigningPublicKey(normalized.signingPublicKey);
      const isValid = await this.cipher.verify(
        normalized.signedPreKey.publicKey,
        normalized.signedPreKey.signature,
        signingKey,
      );
      if (!isValid) return null;

      // PROTO-CRYPTO-07: the signedPreKey signature only covers the signed
      // pre-key public key, so a relay can still swap or inject one-time pre-keys
      // while it verifies. At the network trust boundary the one-time pre-keys
      // are only trustworthy when the whole-bundle signature (computed by the
      // sender over the *received* one-time set) verifies. We verify against the
      // as-received bundle — normalize only sorts/dedups/drops entries, never
      // adds them, so the surviving normalized one-time keys remain a
      // sender-signed subset. If the signature is missing (legacy bundle) or
      // invalid (tampered), drop the one-time pre-keys rather than trusting
      // attacker-influenced ephemeral material — the signed pre-key path still
      // works.
      //
      // On the 'persistence' path the bundle is our own, already whole-bundle-
      // verified at receipt and then locally consumed (which strips the now-stale
      // signature), so the persisted one-time set is trusted as-is.
      let oneTimePreKeys = normalized.oneTimePreKeys;
      if (source === 'network') {
        const bundleSignatureValid = bundle.bundleSignature
          ? await this.cipher.verify(
              serializePreKeyBundleForSigning(bundle),
              bundle.bundleSignature,
              signingKey,
            )
          : false;
        if (!bundleSignatureValid) {
          if (bundle.bundleSignature) {
            console.warn(
              `[PreKey] Rejected one-time pre-keys for ${peerId.slice(0, 8)}: bundle signature failed verification (tamper?)`,
            );
          }
          oneTimePreKeys = [];
        }
      }

      // Validate public keys are importable ECDH keys.
      // Parallelize the imports — each is ~50-200ms on Firefox P-256,
      // so sequential validation of 20 keys would take 1-4 seconds.
      await Promise.all([
        this.importEcdhPublicKey(normalized.signedPreKey.publicKey),
        ...oneTimePreKeys.map((entry) => this.importEcdhPublicKey(entry.publicKey)),
      ]);
      return { ...normalized, oneTimePreKeys };
    } catch {
      return null;
    }
  }

  private async exportEcdhPublicKey(key: CryptoKey): Promise<string> {
    const raw = await crypto.subtle.exportKey('raw', key);
    return arrayBufferToBase64(raw);
  }

  private async exportEcdhPrivateKey(key: CryptoKey): Promise<string> {
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', key);
    return arrayBufferToBase64(pkcs8);
  }

  private async importEcdhPublicKey(rawBase64: string): Promise<CryptoKey> {
    return crypto.subtle.importKey(
      'raw',
      base64ToArrayBuffer(rawBase64),
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      [],
    );
  }

  private async importEcdhPrivateKey(pkcs8Base64: string): Promise<CryptoKey> {
    return crypto.subtle.importKey(
      'pkcs8',
      base64ToArrayBuffer(pkcs8Base64),
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
  }

  private generateMessageId(): string {
    return crypto.randomUUID();
  }
}

// ── Base64 Utilities ──────────────────────────────────────────────────────────

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}
