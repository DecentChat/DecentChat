// ---------------------------------------------------------------------------
// Attachment type helpers — pure, dependency-free, unit-testable.
//
// Used to decide how an attachment renders in a chat bubble:
//   - images render inline (thumbnail + lightbox)
//   - everything else keeps the tap-to-open file button
//
// Detection prefers the declared MIME type and falls back to the filename
// extension, because some senders/platforms supply a generic
// "application/octet-stream" MIME for real images.
// ---------------------------------------------------------------------------

export interface AttachmentLike {
  name?: string;
  mimeType?: string;
}

const IMAGE_EXTENSIONS = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic', 'heif',
]);

const VIDEO_EXTENSIONS = new Set([
  'mp4', 'mov', 'webm', 'm4v', 'avi', 'mkv', '3gp',
]);

function extensionOf(name?: string): string {
  if (!name) return '';
  const trimmed = name.trim().toLowerCase();
  const dot = trimmed.lastIndexOf('.');
  if (dot < 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot + 1);
}

function mimeIsImage(mimeType?: string): boolean {
  return typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('image/');
}

function mimeIsVideo(mimeType?: string): boolean {
  return typeof mimeType === 'string' && mimeType.toLowerCase().startsWith('video/');
}

/** True when the attachment should be rendered inline as an image. */
export function isImageAttachment(attachment: AttachmentLike | null | undefined): boolean {
  if (!attachment) return false;
  if (mimeIsImage(attachment.mimeType)) return true;
  // SVGs can be risky to render inline from untrusted peers; allow only via
  // explicit image/* MIME above, not via extension fallback.
  const ext = extensionOf(attachment.name);
  if (ext === 'svg') return false;
  return IMAGE_EXTENSIONS.has(ext);
}

/** True when the attachment is a video (not rendered inline in v1). */
export function isVideoAttachment(attachment: AttachmentLike | null | undefined): boolean {
  if (!attachment) return false;
  if (mimeIsVideo(attachment.mimeType)) return true;
  return VIDEO_EXTENSIONS.has(extensionOf(attachment.name));
}
