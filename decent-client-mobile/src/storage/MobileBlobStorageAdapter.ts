import { MemoryBlobStorage } from '@decentchat/protocol';
import type { BlobStorageAdapter } from 'decent-client-core';

/**
 * Temporary mobile blob storage adapter.
 *
 * This keeps mobile compiling against the shared adapter contract until
 * a durable native-backed implementation is introduced.
 */
export class MobileBlobStorageAdapter extends MemoryBlobStorage implements BlobStorageAdapter {}
