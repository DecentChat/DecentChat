import { describe, expect, test } from 'bun:test';
import {
  buildNegentropyStateSet,
  buildRequestedSyncMessages,
  resolveNegentropyDiff,
} from '../src/crdt/NegentropySync';

describe('buildNegentropyStateSet', () => {
  test('builds state items from message ids and timestamps', () => {
    const result = buildNegentropyStateSet([
      { id: 'm-1', timestamp: 10 },
      { id: 'm-2', timestamp: '11' },
      { id: '', timestamp: 12 },
      { id: 'm-3' },
    ]);

    expect(result).toEqual([
      { id: 'm-1', timestamp: 10 },
      { id: 'm-2', timestamp: 11 },
      { id: 'm-3', timestamp: 0 },
    ]);
  });
});

describe('resolveNegentropyDiff', () => {
  test('returns missing ids and excess messages mapped to sync payload format', () => {
    const localMessages = [
      { id: 'm-1', channelId: 'ch-1', senderId: 'peer-a', content: 'A', timestamp: 10, type: 'text' },
      { id: 'm-2', channelId: 'ch-1', senderId: 'peer-b', content: 'B', timestamp: 20, prevHash: 'prev-2' },
      { id: 'm-3', channelId: 'ch-2', senderId: 'peer-c', content: 'C', timestamp: 30, type: 'system' },
    ];

    const result = resolveNegentropyDiff(localMessages, {
      need: ['m-9', '', 'm-10'],
      excess: ['m-3', 'm-2'],
    });

    expect(result.missingIds).toEqual(['m-9', 'm-10']);
    expect(result.excessMessages).toEqual([
      {
        id: 'm-2',
        channelId: 'ch-1',
        senderId: 'peer-b',
        content: 'B',
        timestamp: 20,
        type: 'text',
        threadId: undefined,
        prevHash: 'prev-2',
        vectorClock: undefined,
      },
      {
        id: 'm-3',
        channelId: 'ch-2',
        senderId: 'peer-c',
        content: 'C',
        timestamp: 30,
        type: 'system',
        threadId: undefined,
        prevHash: '',
        vectorClock: undefined,
      },
    ]);
  });
});

describe('buildRequestedSyncMessages', () => {
  test('filters requested ids and returns messages sorted by timestamp', () => {
    const localMessages = [
      { id: 'm-3', channelId: 'ch-1', senderId: 'peer-c', content: 'C', timestamp: 30 },
      { id: 'm-1', channelId: 'ch-1', senderId: 'peer-a', content: 'A', timestamp: 10, type: 'file' },
      { id: 'm-2', channelId: 'ch-1', senderId: 'peer-b', content: 'B', timestamp: 20 },
    ];

    const result = buildRequestedSyncMessages(localMessages, ['m-3', 'm-1', 123]);

    expect(result.map((entry) => entry.id)).toEqual(['m-1', 'm-3']);
    expect(result.map((entry) => entry.type)).toEqual(['file', 'text']);
  });
});
