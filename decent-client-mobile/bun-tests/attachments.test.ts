import { describe, expect, test } from 'bun:test';
import { isImageAttachment, isVideoAttachment } from '../src/lib/attachments';

describe('isImageAttachment', () => {
  test('detects by image/* MIME type', () => {
    expect(isImageAttachment({ name: 'x', mimeType: 'image/png' })).toBe(true);
    expect(isImageAttachment({ name: 'x', mimeType: 'image/jpeg' })).toBe(true);
    expect(isImageAttachment({ name: 'x', mimeType: 'IMAGE/WEBP' })).toBe(true);
  });

  test('falls back to extension when MIME is generic', () => {
    expect(isImageAttachment({ name: 'photo.JPG', mimeType: 'application/octet-stream' })).toBe(true);
    expect(isImageAttachment({ name: 'pic.png' })).toBe(true);
    expect(isImageAttachment({ name: 'shot.heic', mimeType: '' })).toBe(true);
  });

  test('rejects non-images', () => {
    expect(isImageAttachment({ name: 'doc.pdf', mimeType: 'application/pdf' })).toBe(false);
    expect(isImageAttachment({ name: 'clip.mp4', mimeType: 'video/mp4' })).toBe(false);
    expect(isImageAttachment({ name: 'notes.txt' })).toBe(false);
  });

  test('does not treat SVG as inline image via extension (XSS caution)', () => {
    expect(isImageAttachment({ name: 'evil.svg' })).toBe(false);
    // but explicit image/svg+xml MIME is honoured
    expect(isImageAttachment({ name: 'logo.svg', mimeType: 'image/svg+xml' })).toBe(true);
  });

  test('handles missing/empty input safely', () => {
    expect(isImageAttachment(null)).toBe(false);
    expect(isImageAttachment(undefined)).toBe(false);
    expect(isImageAttachment({})).toBe(false);
    expect(isImageAttachment({ name: 'noext' })).toBe(false);
    expect(isImageAttachment({ name: 'trailingdot.' })).toBe(false);
  });
});

describe('isVideoAttachment', () => {
  test('detects by video/* MIME type', () => {
    expect(isVideoAttachment({ name: 'x', mimeType: 'video/mp4' })).toBe(true);
    expect(isVideoAttachment({ name: 'x', mimeType: 'VIDEO/QUICKTIME' })).toBe(true);
  });

  test('falls back to extension', () => {
    expect(isVideoAttachment({ name: 'clip.MOV' })).toBe(true);
    expect(isVideoAttachment({ name: 'movie.webm', mimeType: 'application/octet-stream' })).toBe(true);
  });

  test('rejects non-videos and empty input', () => {
    expect(isVideoAttachment({ name: 'pic.png', mimeType: 'image/png' })).toBe(false);
    expect(isVideoAttachment(null)).toBe(false);
    expect(isVideoAttachment({})).toBe(false);
  });
});
