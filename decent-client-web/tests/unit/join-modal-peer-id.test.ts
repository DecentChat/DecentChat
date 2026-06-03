/**
 * join-modal-peer-id.test.ts — JOIN-WEB-PROMPT-DEADEND
 *
 * The missing-peerId fallback used to call window.prompt(), which is a no-op in
 * Capacitor/WebView and increasingly blocked in browsers — a null return
 * silently abandoned the join with no feedback. This locks in the replacement:
 * an in-modal Peer ID input field with validation and a visible error message.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const MODAL_PATH = join(
  import.meta.dir,
  '../../src/lib/components/modals/JoinWorkspaceModal.svelte',
);
const rawSource = readFileSync(MODAL_PATH, 'utf8');

// Strip comments so we assert on actual CODE, not explanatory comments that may
// legitimately mention the old window.prompt() behavior.
const source = rawSource
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')
  .replace(/<!--[\s\S]*?-->/g, '');

describe('JoinWorkspaceModal missing-peerId handling (JOIN-WEB-PROMPT-DEADEND)', () => {
  test('does NOT use window.prompt() for the missing peer-id fallback', () => {
    // No bare prompt( call, and no window.prompt( call.
    expect(/(^|[^.\w])prompt\s*\(/.test(source)).toBe(false);
    expect(source.includes('window.prompt(')).toBe(false);
  });

  test('renders an in-modal Peer ID input field bound to state', () => {
    expect(source).toContain('id="join-peer-id"');
    expect(source).toContain('bind:value={peerIdInput}');
    expect(source).toContain('needsPeerId');
  });

  test('surfaces a clear error message instead of silently abandoning the join', () => {
    // On empty/invalid input the modal sets peerIdError and returns early
    // (rather than returning silently like the old prompt() null path).
    expect(source).toContain('peerIdError');
    expect(source).toContain('Enter the Peer ID');
    expect(source).toContain('join-peer-id-error');
  });

  test('only requires the Peer ID field when the invite actually lacks peer info', () => {
    // needsPeerId is derived from a parsed invite that has no peerId.
    expect(source).toMatch(/needsPeerId\s*=\s*!!.*&&\s*!parsed\.error\s*&&\s*!parsed\.peerId/);
  });
});
