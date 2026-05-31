import { describe, expect, test } from 'bun:test';
import {
  NotificationService,
  type AppNotification,
  type NotificationBackend,
  type NotificationPermission,
} from '../src/native/notifications';

class FakeBackend implements NotificationBackend {
  permission: NotificationPermission = 'default';
  supported = true;
  shown: AppNotification[] = [];
  cleared: string[] = [];

  isSupported(): boolean {
    return this.supported;
  }
  async getPermission(): Promise<NotificationPermission> {
    return this.permission;
  }
  async requestPermission(): Promise<NotificationPermission> {
    this.permission = 'granted';
    return this.permission;
  }
  async show(notification: AppNotification): Promise<void> {
    this.shown.push(notification);
  }
  async clear(channelId: string): Promise<void> {
    this.cleared.push(channelId);
  }
}

describe('NotificationService', () => {
  test('does not show when permission is not granted', async () => {
    const backend = new FakeBackend();
    backend.permission = 'default';
    const service = new NotificationService(backend);

    await service.notify({ id: 'chat:c1', title: 'T', body: 'B', data: { channelId: 'c1' } });
    expect(backend.shown).toHaveLength(0);
  });

  test('shows once permission is granted', async () => {
    const backend = new FakeBackend();
    backend.permission = 'granted';
    const service = new NotificationService(backend);

    await service.notify({ id: 'chat:c1', title: 'T', body: 'B', data: { channelId: 'c1' } });
    expect(backend.shown).toHaveLength(1);
    expect(backend.shown[0]!.title).toBe('T');
  });

  test('does not show when backend is unsupported', async () => {
    const backend = new FakeBackend();
    backend.supported = false;
    backend.permission = 'granted';
    const service = new NotificationService(backend);

    await service.notify({ id: 'chat:c1', title: 'T', body: 'B' });
    expect(backend.shown).toHaveLength(0);
  });

  test('requestPermission delegates to the backend', async () => {
    const backend = new FakeBackend();
    const service = new NotificationService(backend);

    const result = await service.requestPermission();
    expect(result).toBe('granted');
  });

  test('clearChannel delegates to the backend', async () => {
    const backend = new FakeBackend();
    const service = new NotificationService(backend);

    await service.clearChannel('c9');
    expect(backend.cleared).toEqual(['c9']);
  });

  test('registerRemotePush throws an explanatory error (no Apple account / relay yet)', async () => {
    const service = new NotificationService(new FakeBackend());
    await expect(service.registerRemotePush()).rejects.toThrow(/Apple Developer account/);
  });
});
