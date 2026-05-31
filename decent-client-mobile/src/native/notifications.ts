// ---------------------------------------------------------------------------
// Notification layer for DecentChat mobile.
//
// Two delivery backends behind one interface:
//   1. Native (Capacitor) -> @capacitor/local-notifications. Works in the iOS
//      Simulator with NO Apple Developer account. Local notifications are
//      scheduled by the app itself on-device; they do not need APNs.
//   2. Web / PWA -> the standard Notification API. Lets us verify behaviour in
//      a browser during development.
//
// IMPORTANT ARCHITECTURAL NOTE (read before adding "real" push):
//   These are LOCAL notifications: the running app posts them itself while it
//   is alive (foreground, or the brief window before iOS suspends a
//   backgrounded WebRTC app). They are NOT remote push.
//
//   True remote push ("phone locked, app killed for an hour, message arrives")
//   requires:
//     - an Apple Developer account ($99/yr) for the Push Notifications
//       capability + APNs auth key, AND
//     - a server that receives the message and forwards it to APNs.
//   DecentChat is serverless P2P, so there is no server that knows a message
//   was sent to you. Adding remote push later means standing up a push-relay
//   service and calling registerRemotePush() below. The seam is intentionally
//   left as an explicit, documented stub so it can be filled in without
//   touching call sites.
// ---------------------------------------------------------------------------

export type NotificationPermission = 'granted' | 'denied' | 'default';

export interface AppNotification {
  /** Stable id so repeat notifications for the same chat can replace, not stack. */
  id: string;
  title: string;
  body: string;
  /** Opaque routing payload delivered back on tap (e.g. { channelId }). */
  data?: Record<string, unknown>;
}

export interface NotificationBackend {
  isSupported(): boolean;
  getPermission(): Promise<NotificationPermission>;
  requestPermission(): Promise<NotificationPermission>;
  show(notification: AppNotification): Promise<void>;
  /** Clear any delivered notifications for this chat (called when it is opened). */
  clear(channelId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Dynamic module loading (mirrors native/plugins.ts so we never hard-bundle
// Capacitor plugins into the web build).
// ---------------------------------------------------------------------------

const loadModule = async <T>(moduleName: string): Promise<T> =>
  (await import(/* @vite-ignore */ moduleName)) as T;

async function loadOptionalModule<T>(moduleName: string): Promise<T | null> {
  try {
    return await loadModule<T>(moduleName);
  } catch {
    return null;
  }
}

type CapacitorCoreModule = {
  Capacitor: { isNativePlatform: () => boolean };
};

type LocalNotificationsModule = {
  LocalNotifications: {
    checkPermissions: () => Promise<{ display: string }>;
    requestPermissions: () => Promise<{ display: string }>;
    schedule: (options: {
      notifications: Array<{
        id: number;
        title: string;
        body: string;
        extra?: Record<string, unknown>;
        schedule?: { at: Date };
      }>;
    }) => Promise<void>;
    getDeliveredNotifications: () => Promise<{ notifications: Array<{ id: number; extra?: Record<string, unknown> }> }>;
    removeDeliveredNotifications: (options: { notifications: Array<{ id: number }> }) => Promise<void>;
    addListener: (
      eventName: 'localNotificationActionPerformed',
      listener: (action: { notification: { extra?: Record<string, unknown> } }) => void,
    ) => Promise<unknown>;
  };
};

async function isNativePlatform(): Promise<boolean> {
  const core = await loadOptionalModule<CapacitorCoreModule>('@capacitor/core');
  return core?.Capacitor.isNativePlatform() ?? false;
}

// Capacitor LocalNotifications requires a 32-bit-int id. Hash the string id.
function stableNumericId(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) {
    hash = (hash * 31 + id.charCodeAt(i)) | 0;
  }
  // Keep it positive and inside Java int range.
  return Math.abs(hash) % 2_000_000_000 || 1;
}

function mapDisplayPermission(display: string): NotificationPermission {
  if (display === 'granted') return 'granted';
  if (display === 'denied') return 'denied';
  return 'default';
}

// ---------------------------------------------------------------------------
// Native backend (Capacitor local notifications)
// ---------------------------------------------------------------------------

class CapacitorNotificationBackend implements NotificationBackend {
  private module: LocalNotificationsModule | null = null;
  private loadAttempted = false;
  // Maps the on-device numeric id back to the channelId so clear() can target it.
  private readonly numericToChannel = new Map<number, string>();

  private async ensureModule(): Promise<LocalNotificationsModule | null> {
    if (this.module) return this.module;
    if (this.loadAttempted) return null;
    this.loadAttempted = true;
    this.module = await loadOptionalModule<LocalNotificationsModule>('@capacitor/local-notifications');
    return this.module;
  }

  isSupported(): boolean {
    return true;
  }

  async getPermission(): Promise<NotificationPermission> {
    const mod = await this.ensureModule();
    if (!mod) return 'default';
    try {
      const result = await mod.LocalNotifications.checkPermissions();
      return mapDisplayPermission(result.display);
    } catch {
      return 'default';
    }
  }

  async requestPermission(): Promise<NotificationPermission> {
    const mod = await this.ensureModule();
    if (!mod) return 'default';
    try {
      const result = await mod.LocalNotifications.requestPermissions();
      return mapDisplayPermission(result.display);
    } catch {
      return 'denied';
    }
  }

  async show(notification: AppNotification): Promise<void> {
    const mod = await this.ensureModule();
    if (!mod) return;

    const numericId = stableNumericId(notification.id);
    const channelId = typeof notification.data?.channelId === 'string' ? notification.data.channelId : undefined;
    if (channelId) this.numericToChannel.set(numericId, channelId);

    try {
      await mod.LocalNotifications.schedule({
        notifications: [
          {
            id: numericId,
            title: notification.title,
            body: notification.body,
            extra: notification.data ?? {},
          },
        ],
      });
    } catch {
      // Best-effort: notifications must never break message handling.
    }
  }

  async clear(channelId: string): Promise<void> {
    const mod = await this.ensureModule();
    if (!mod) return;
    try {
      const delivered = await mod.LocalNotifications.getDeliveredNotifications();
      const toRemove = delivered.notifications
        .filter((n) => {
          const extraChannel = n.extra?.channelId;
          if (typeof extraChannel === 'string') return extraChannel === channelId;
          return this.numericToChannel.get(n.id) === channelId;
        })
        .map((n) => ({ id: n.id }));
      if (toRemove.length > 0) {
        await mod.LocalNotifications.removeDeliveredNotifications({ notifications: toRemove });
      }
    } catch {
      // Best-effort.
    }
  }
}

// ---------------------------------------------------------------------------
// Web backend (Notification API)
// ---------------------------------------------------------------------------

class WebNotificationBackend implements NotificationBackend {
  // Track live Notification handles per channel so we can close() them on open.
  private readonly active = new Map<string, Notification[]>();

  isSupported(): boolean {
    return typeof window !== 'undefined' && 'Notification' in window;
  }

  async getPermission(): Promise<NotificationPermission> {
    if (!this.isSupported()) return 'default';
    return Notification.permission as NotificationPermission;
  }

  async requestPermission(): Promise<NotificationPermission> {
    if (!this.isSupported()) return 'default';
    try {
      const result = await Notification.requestPermission();
      return result as NotificationPermission;
    } catch {
      return 'denied';
    }
  }

  async show(notification: AppNotification): Promise<void> {
    if (!this.isSupported() || Notification.permission !== 'granted') return;

    const channelId = typeof notification.data?.channelId === 'string' ? notification.data.channelId : undefined;

    try {
      const handle = new Notification(notification.title, {
        body: notification.body,
        tag: notification.id, // same tag replaces the previous one instead of stacking
        data: notification.data,
      });

      handle.onclick = () => {
        window.focus();
        if (channelId) {
          window.dispatchEvent(
            new CustomEvent('app:notification-open', { detail: { channelId } }),
          );
        }
        handle.close();
      };

      if (channelId) {
        const list = this.active.get(channelId) ?? [];
        list.push(handle);
        this.active.set(channelId, list);
      }
    } catch {
      // Best-effort.
    }
  }

  async clear(channelId: string): Promise<void> {
    const list = this.active.get(channelId);
    if (!list) return;
    for (const handle of list) {
      try {
        handle.close();
      } catch {
        // ignore
      }
    }
    this.active.delete(channelId);
  }
}

// ---------------------------------------------------------------------------
// No-op backend (SSR / unsupported environments)
// ---------------------------------------------------------------------------

class NoopNotificationBackend implements NotificationBackend {
  isSupported(): boolean {
    return false;
  }
  async getPermission(): Promise<NotificationPermission> {
    return 'default';
  }
  async requestPermission(): Promise<NotificationPermission> {
    return 'default';
  }
  async show(): Promise<void> {
    /* no-op */
  }
  async clear(): Promise<void> {
    /* no-op */
  }
}

// ---------------------------------------------------------------------------
// Public service
// ---------------------------------------------------------------------------

export class NotificationService {
  private backend: NotificationBackend;
  private backendResolved = false;

  constructor(backend?: NotificationBackend) {
    // Default to noop until resolveBackend() picks the real one. Allowing an
    // injected backend keeps this unit-testable without a DOM or Capacitor.
    this.backend = backend ?? new NoopNotificationBackend();
    this.backendResolved = backend !== undefined;
  }

  /** Lazily choose native vs web backend on first use. */
  private async resolveBackend(): Promise<NotificationBackend> {
    if (this.backendResolved) return this.backend;
    this.backendResolved = true;

    if (await isNativePlatform()) {
      this.backend = new CapacitorNotificationBackend();
    } else {
      const web = new WebNotificationBackend();
      this.backend = web.isSupported() ? web : new NoopNotificationBackend();
    }
    return this.backend;
  }

  async isSupported(): Promise<boolean> {
    const backend = await this.resolveBackend();
    return backend.isSupported();
  }

  async getPermission(): Promise<NotificationPermission> {
    const backend = await this.resolveBackend();
    return backend.getPermission();
  }

  async requestPermission(): Promise<NotificationPermission> {
    const backend = await this.resolveBackend();
    return backend.requestPermission();
  }

  async notify(notification: AppNotification): Promise<void> {
    const backend = await this.resolveBackend();
    if (!backend.isSupported()) return;
    if ((await backend.getPermission()) !== 'granted') return;
    await backend.show(notification);
  }

  async clearChannel(channelId: string): Promise<void> {
    const backend = await this.resolveBackend();
    await backend.clear(channelId);
  }

  // -------------------------------------------------------------------------
  // Remote push (APNs) — intentionally unimplemented.
  //
  // To enable later you need: (1) an Apple Developer account with the Push
  // Notifications capability + an APNs auth key, and (2) a push-relay server
  // that receives a message and forwards it to APNs (DecentChat is serverless
  // P2P, so this server does not exist yet). When both exist, wire
  // @capacitor/push-notifications here, register the device token with the
  // relay, and the rest of the app can stay unchanged.
  // -------------------------------------------------------------------------
  async registerRemotePush(): Promise<never> {
    throw new Error(
      'Remote push (APNs) is not available: it requires an Apple Developer account ' +
        'and a push-relay server. Local notifications are used instead. See ' +
        'src/native/notifications.ts for the integration seam.',
    );
  }
}
