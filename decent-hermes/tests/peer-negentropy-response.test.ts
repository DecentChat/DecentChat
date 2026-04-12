import { afterEach, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ResolvedDecentChatAccount } from '../src/types.js';

const tempDirs: string[] = [];

function makeAccount(dataDir: string): ResolvedDecentChatAccount {
  return {
    accountId: 'test-account',
    enabled: true,
    dmPolicy: 'allow-all',
    configured: true,
    seedPhrase: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about',
    signalingServer: 'https://0.peerjs.com/',
    invites: [],
    alias: 'NegentropyBot',
    dataDir,
    streamEnabled: true,
    replyToMode: 'off',
    replyToModeByChatType: {},
    thread: {
      historyScope: 'channel',
      inheritParent: true,
      initialHistoryLimit: 100,
    },
  };
}

describe('DecentChatNodePeer negentropy responses', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('queues a rejected negentropy response when transport.send returns false', async () => {
    const { DecentChatNodePeer } = await import(`../src/peer/DecentChatNodePeer.js?real=${Date.now()}`);
    const dataDir = mkdtempSync(join(tmpdir(), 'decent-hermes-negentropy-'));
    tempDirs.push(dataDir);

    const peer = new DecentChatNodePeer({
      account: makeAccount(dataDir),
      onIncomingMessage: async () => {},
      onReply: () => {},
      log: {
        info: () => {},
        debug: () => {},
        warn: () => {},
        error: () => {},
      },
    });

    const sentPayloads: any[] = [];
    const queuedPayloads: Array<{ peerId: string; payload: any }> = [];
    (peer as any).transport = {
      send: (_peerId: string, payload: any) => {
        sentPayloads.push(payload);
        return false;
      },
      destroy: () => {},
    };
    (peer as any).enqueueOffline = async (peerId: string, payload: any) => {
      queuedPayloads.push({ peerId, payload });
    };
    (peer as any).workspaceManager = {
      getWorkspace: (_wsId: string) => ({
        id: 'ws-1',
        members: [{ peerId: 'peer-remote' }],
        channels: [],
      }),
    };

    await (peer as any).handleNegentropyQuery('peer-remote', {
      workspaceId: 'ws-1',
      channelId: 'missing-channel',
      requestId: 'req-1',
      query: { items: [] },
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.type).toBe('message-sync-negentropy-response');
    expect(sentPayloads[0]?.error).toBe('rejected');
    expect(queuedPayloads).toEqual([
      {
        peerId: 'peer-remote',
        payload: expect.objectContaining({
          type: 'message-sync-negentropy-response',
          requestId: 'req-1',
          error: 'rejected',
        }),
      },
    ]);

    peer.destroy();
  });

  test('single-channel workspace falls back to the sole canonical channel instead of rejecting unknown provisional channel id', async () => {
    const { DecentChatNodePeer } = await import(`../src/peer/DecentChatNodePeer.js?real=${Date.now()}`);
    const dataDir = mkdtempSync(join(tmpdir(), 'decent-hermes-negentropy-fallback-'));
    tempDirs.push(dataDir);

    const peer = new DecentChatNodePeer({
      account: makeAccount(dataDir),
      onIncomingMessage: async () => {},
      onReply: () => {},
      log: {
        info: () => {},
        debug: () => {},
        warn: () => {},
        error: () => {},
      },
    });

    const sentPayloads: any[] = [];
    (peer as any).transport = {
      send: (_peerId: string, payload: any) => {
        sentPayloads.push(payload);
        return true;
      },
      destroy: () => {},
    };
    (peer as any).workspaceManager = {
      getWorkspace: (_wsId: string) => ({
        id: 'ws-1',
        members: [{ peerId: 'peer-remote' }],
        channels: [{ id: 'canonical-channel' }],
      }),
    };
    (peer as any).messageStore = {
      getMessages: (channelId: string) => {
        expect(channelId).toBe('canonical-channel');
        return [];
      },
    };

    await (peer as any).handleNegentropyQuery('peer-remote', {
      workspaceId: 'ws-1',
      channelId: 'provisional-channel',
      requestId: 'req-2',
      query: { ranges: [] },
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]?.type).toBe('message-sync-negentropy-response');
    expect(sentPayloads[0]?.error).toBeUndefined();
    expect(sentPayloads[0]?.channelId).toBe('canonical-channel');

    peer.destroy();
  });
});
