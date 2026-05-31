import { describe, expect, test } from 'bun:test';
import * as core from '../src/index';

describe('core blob storage exports', () => {
  test('does not export IndexedDBBlobStorage from the core entrypoint', () => {
    expect((core as Record<string, unknown>).IndexedDBBlobStorage).toBeUndefined();
  });
});
