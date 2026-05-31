import { describe, expect, test } from 'bun:test';

describe('mobile blob storage adapter', () => {
  test('exports a mobile blob storage adapter class', async () => {
    const mod = await import('../src/storage/MobileBlobStorageAdapter');
    expect(typeof mod.MobileBlobStorageAdapter).toBe('function');
  });
});
