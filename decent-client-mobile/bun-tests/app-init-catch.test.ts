/**
 * app-init-catch.test.ts — ONB-IDB-FAIL-NOTEST (mobile parallel)
 *
 * Mobile App.svelte must catch a failed controller.init() (e.g. blocked
 * IndexedDB / key storage on first run) and surface a recovery message
 * instead of stalling on a blank/checking screen. This locks in the
 * init-catch contract at the source level (the same approach the web client
 * uses for component-shape tests), since App.svelte cannot be rendered under
 * bun:test without a DOM.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const APP_PATH = join(import.meta.dir, '../src/App.svelte');
const source = readFileSync(APP_PATH, 'utf8');

describe('Mobile App.svelte init-catch (ONB-IDB-FAIL)', () => {
  test('bootstrap wraps controller.init() in a try/catch', () => {
    // The bootstrap path awaits init() inside a try and has a catch arm.
    expect(source).toMatch(/await\s+mobileController\.init\(/);
    expect(source).toMatch(/}\s*catch\s*\(error\)\s*{/);
  });

  test('init failure sets a user-visible initError instead of stalling', () => {
    // On failure we record an error message and fall back to a usable state
    // (onboarding 'required') rather than leaving onboardingState = 'checking'.
    expect(source).toContain('initError = message');
    expect(source).toMatch(/Failed to initialize identity/);
    expect(source).toMatch(/onboardingState\s*=\s*'required'/);
  });

  test('initError is rendered in the UI (role=status) so the failure is not silent', () => {
    expect(source).toContain('{#if initError}');
    expect(source).toMatch(/class="init-error"\s+role="status">\{initError\}/);
  });
});
