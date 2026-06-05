import { describe, expect, test } from 'bun:test';
import {
  accumulateChannelSyncResults,
  buildNegentropyStateSet,
  buildRequestedSyncMessages,
  resolveNegentropyDiff,
  type ChannelSyncOutcome,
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

describe('accumulateChannelSyncResults', () => {
  const wireMsg = (id: string) => ({
    id,
    channelId: 'ch',
    senderId: 'peer',
    content: id,
    timestamp: 0,
    type: 'text' as const,
    threadId: undefined,
    prevHash: '',
    vectorClock: undefined,
  });

  test('aggregates missing ids and push messages across channels', () => {
    const outcomes: ChannelSyncOutcome[] = [
      { channelId: 'ch-1', missingIds: ['m-1', 'm-2'], excessMessages: [wireMsg('e-1')] },
      { channelId: 'ch-2', missingIds: [], excessMessages: [] },
      { channelId: 'ch-3', missingIds: ['m-9'], excessMessages: [wireMsg('e-2'), wireMsg('e-3')] },
    ];

    const result = accumulateChannelSyncResults(outcomes);

    expect(result.messageIdsByChannel).toEqual({ 'ch-1': ['m-1', 'm-2'], 'ch-3': ['m-9'] });
    expect(result.pushMessages.map((m) => m.id)).toEqual(['e-1', 'e-2', 'e-3']);
    expect(result.failures).toEqual([]);
  });

  test('isolates a failed channel without dropping successful channels', () => {
    const boom = new Error('Negentropy query timeout for abc');
    const outcomes: ChannelSyncOutcome[] = [
      { channelId: 'ch-ok', missingIds: ['m-1'], excessMessages: [wireMsg('e-1')] },
      { channelId: 'ch-timeout', error: boom },
      { channelId: 'ch-ok-2', missingIds: ['m-2'] },
    ];

    const result = accumulateChannelSyncResults(outcomes);

    // The timed-out channel is skipped entirely...
    expect(result.messageIdsByChannel).toEqual({ 'ch-ok': ['m-1'], 'ch-ok-2': ['m-2'] });
    // ...but the channels that succeeded still produce fetch + push payloads.
    expect(result.pushMessages.map((m) => m.id)).toEqual(['e-1']);
    expect(result.failures).toEqual([{ channelId: 'ch-timeout', error: boom }]);
  });

  test('reports a failure even when every channel fails (no partial fetch sent)', () => {
    const outcomes: ChannelSyncOutcome[] = [
      { channelId: 'ch-a', error: new Error('rejected') },
      { channelId: 'ch-b', error: new Error('timeout') },
    ];

    const result = accumulateChannelSyncResults(outcomes);

    expect(result.messageIdsByChannel).toEqual({});
    expect(result.pushMessages).toEqual([]);
    expect(result.failures.map((f) => f.channelId)).toEqual(['ch-a', 'ch-b']);
  });

  test('normalizes blank / non-string missing ids before mapping', () => {
    const outcomes: ChannelSyncOutcome[] = [
      { channelId: 'ch-1', missingIds: ['m-1', '', '  ', 'm-2'] as unknown as string[] },
    ];

    const result = accumulateChannelSyncResults(outcomes);

    expect(result.messageIdsByChannel).toEqual({ 'ch-1': ['m-1', 'm-2'] });
  });
});
