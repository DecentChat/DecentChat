import { describe, expect, test } from 'bun:test';
import {
  isChatOnScreen,
  shouldNotify,
  prepareNotification,
  type InboundEvent,
  type NotificationViewState,
} from '../src/app/notificationPolicy';

const foregroundOnChannel = (channelId: string): NotificationViewState => ({
  activeChannelId: channelId,
  isForeground: true,
});

const messageEvent = (overrides: Partial<InboundEvent> = {}): InboundEvent => ({
  kind: 'message',
  channelId: 'chan-1',
  senderName: 'Bob',
  preview: 'hello there',
  conversationTitle: '#general',
  ...overrides,
});

describe('isChatOnScreen', () => {
  test('true only when foreground AND the active channel matches', () => {
    expect(isChatOnScreen('chan-1', foregroundOnChannel('chan-1'))).toBe(true);
  });

  test('false when a different channel is open', () => {
    expect(isChatOnScreen('chan-1', foregroundOnChannel('chan-2'))).toBe(false);
  });

  test('false when app is backgrounded even if the channel matches', () => {
    expect(isChatOnScreen('chan-1', { activeChannelId: 'chan-1', isForeground: false })).toBe(false);
  });

  test('false when no channel is open (chat list / other tab)', () => {
    expect(isChatOnScreen('chan-1', { activeChannelId: null, isForeground: true })).toBe(false);
  });
});

describe('shouldNotify (default policy: notify only when chat is not on-screen)', () => {
  test('suppresses notification for the chat currently open in foreground', () => {
    expect(shouldNotify(messageEvent(), foregroundOnChannel('chan-1'))).toBe(false);
  });

  test('notifies when viewing a different chat', () => {
    expect(shouldNotify(messageEvent(), foregroundOnChannel('chan-2'))).toBe(true);
  });

  test('notifies when on the chat list (no channel open)', () => {
    expect(shouldNotify(messageEvent(), { activeChannelId: null, isForeground: true })).toBe(true);
  });

  test('notifies when app is backgrounded', () => {
    expect(shouldNotify(messageEvent(), { activeChannelId: 'chan-1', isForeground: false })).toBe(true);
  });

  test('a DM is suppressed when its conversation is open', () => {
    const dm = messageEvent({ kind: 'dm', channelId: 'dm-7' });
    expect(shouldNotify(dm, foregroundOnChannel('dm-7'))).toBe(false);
  });

  test('an incoming call notifies even while on a different chat', () => {
    const call = messageEvent({ kind: 'call', channelId: 'call-9' });
    expect(shouldNotify(call, foregroundOnChannel('chan-1'))).toBe(true);
  });
});

describe('prepareNotification', () => {
  test('returns null when policy says do not notify', () => {
    expect(prepareNotification(messageEvent(), foregroundOnChannel('chan-1'))).toBeNull();
  });

  test('channel message: title is the channel, body is "Sender: text"', () => {
    const prepared = prepareNotification(messageEvent(), foregroundOnChannel('other'));
    expect(prepared).not.toBeNull();
    expect(prepared!.title).toBe('#general');
    expect(prepared!.body).toBe('Bob: hello there');
    expect(prepared!.data).toEqual({ channelId: 'chan-1', kind: 'message' });
  });

  test('DM: title is the sender, body is just the message', () => {
    const dm = messageEvent({ kind: 'dm', channelId: 'dm-7', senderName: 'Alice', preview: 'yo' });
    const prepared = prepareNotification(dm, { activeChannelId: null, isForeground: true });
    expect(prepared!.title).toBe('Alice');
    expect(prepared!.body).toBe('yo');
  });

  test('call: title and body describe the incoming call', () => {
    const call = messageEvent({ kind: 'call', channelId: 'call-9', senderName: 'Carol' });
    const prepared = prepareNotification(call, { activeChannelId: null, isForeground: true });
    expect(prepared!.title).toBe('Incoming call');
    expect(prepared!.body).toContain('Carol');
  });

  test('uses a per-channel id so repeat messages replace instead of stack', () => {
    const a = prepareNotification(messageEvent({ preview: 'first' }), { activeChannelId: null, isForeground: true });
    const b = prepareNotification(messageEvent({ preview: 'second' }), { activeChannelId: null, isForeground: true });
    expect(a!.id).toBe(b!.id);
    expect(a!.id).toBe('chat:chan-1');
  });

  test('truncates very long message bodies', () => {
    const long = 'x'.repeat(500);
    const prepared = prepareNotification(messageEvent({ preview: long }), { activeChannelId: null, isForeground: true });
    expect(prepared!.body.length).toBeLessThanOrEqual(141); // 140 + ellipsis budget
    expect(prepared!.body.endsWith('…')).toBe(true);
  });
});
