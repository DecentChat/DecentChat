import type { BlobStorage } from '@decentchat/protocol';

/**
 * Platform-specific adapter contract for media blob persistence.
 *
 * Web can provide IndexedDB-backed storage, while mobile can provide
 * an in-memory or SQLite-backed implementation.
 */
export interface BlobStorageAdapter extends BlobStorage {}
