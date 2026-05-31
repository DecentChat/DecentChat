// ---------------------------------------------------------------------------
// Notification policy: decides whether an inbound event should raise a
// notification, given what the user is currently looking at.
//
// Behaviour (chosen default): notify only when the relevant chat is NOT
// on-screen — i.e. standard messaging-app behaviour. A chat counts as
// on-screen when the app is in the foreground AND that exact channel is the
// open conversation.
//
// Pure functions only: no DOM, no Capacitor, no stores — trivially testable.
// ---------------------------------------------------------------------------

export interface NotificationViewState {
  /** The channelId of the conversation currently open, or null if none. */
  activeChannelId: string | null;
  /** Whether the app is in the foreground / visible. */
  isForeground: boolean;
}

export interface InboundEvent {
  kind: 'message' | 'dm' | 'call';
  channelId: string;
  /** Display name of the sender (already resolved). */
  senderName: string;
  /** Message text (for calls this is a synthetic label). */
  preview: string;
  /** Conversation title, e.g. "#general" or a contact's name. */
  conversationTitle: string;
}

export interface PreparedNotification {
  id: string;
  title: string;
  body: string;
  data: { channelId: string; kind: InboundEvent['kind'] };
}

/**
 * Returns true when the user is actively looking at this exact chat, so a
 * notification would be redundant/annoying.
 */
export function isChatOnScreen(channelId: string, view: NotificationViewState): boolean {
  return view.isForeground && view.activeChannelId === channelId;
}

/**
 * Decide whether to notify for an inbound event.
 *
 * - Calls always notify (an incoming call is never "already on screen" in a way
 *   that should suppress the ring), unless the user is in that exact channel
 *   in the foreground.
 * - Messages/DMs notify only when their chat is not on-screen.
 */
export function shouldNotify(event: InboundEvent, view: NotificationViewState): boolean {
  return !isChatOnScreen(event.channelId, view);
}

/**
 * Build the user-facing notification payload for an inbound event.
 * Returns null when policy says not to notify.
 */
export function prepareNotification(
  event: InboundEvent,
  view: NotificationViewState,
): PreparedNotification | null {
  if (!shouldNotify(event, view)) return null;

  let title: string;
  let body: string;

  if (event.kind === 'call') {
    title = `Incoming call`;
    body = `${event.senderName} is calling…`;
  } else if (event.kind === 'dm') {
    // DM: title is the sender, body is the message.
    title = event.senderName;
    body = truncate(event.preview, 140);
  } else {
    // Channel message: title is the channel, body is "Sender: message".
    title = event.conversationTitle;
    body = truncate(`${event.senderName}: ${event.preview}`, 140);
  }

  return {
    // One notification slot per channel: a newer message for the same chat
    // replaces the older one instead of stacking.
    id: `chat:${event.channelId}`,
    title,
    body,
    data: { channelId: event.channelId, kind: event.kind },
  };
}

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}
