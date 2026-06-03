import { test, expect } from '@playwright/test';

/**
 * indexeddb-blocked-startup.spec.ts — ONB-IDB-FAIL-NOTEST / ONB-ERR-01
 *
 * A failed/blocked IndexedDB first-run (private mode, quota, cross-tab lock)
 * must surface the recovery error UI — heading + Retry + Clear Local Data —
 * instead of a stuck/blank welcome screen.
 *
 * We stub indexedDB.open (via addInitScript, so it runs before app code) to
 * synchronously dispatch a "blocked" error, simulating a stale cross-tab lock.
 */

test.describe('IndexedDB-blocked first-run recovery UI', () => {
  test.setTimeout(60000);

  test('a blocked IndexedDB open surfaces the startup recovery UI', async ({ page }) => {
    await page.addInitScript(() => {
      const realOpen = indexedDB.open.bind(indexedDB);
      // Force every open() to fail as if blocked by another tab/version-change.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (indexedDB as any).open = function patchedOpen(..._args: any[]) {
        const request: any = {
          result: undefined,
          error: Object.assign(new DOMException('IndexedDB blocked', 'InvalidStateError'), { code: 'blocked' }),
          onsuccess: null as null | ((ev: any) => void),
          onerror: null as null | ((ev: any) => void),
          onblocked: null as null | ((ev: any) => void),
          onupgradeneeded: null as null | ((ev: any) => void),
          addEventListener(type: string, cb: (ev: any) => void) { (request as any)['on' + type] = cb; },
          removeEventListener() {},
        };
        setTimeout(() => {
          request.onerror?.({ target: request });
          request.onblocked?.({ target: request });
        }, 0);
        return request as IDBOpenDBRequest;
      };
      // Keep a reference so we don't trip "unused" lints.
      (window as any).__realIndexedDbOpen = realOpen;
    });

    await page.goto('/app');

    // The recovery surface must appear (not a blank/stuck welcome).
    await expect(page.getByRole('heading', { name: /failed to initialize/i })).toBeVisible({ timeout: 35000 });
    await expect(page.getByRole('button', { name: /^retry$/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /clear local data/i })).toBeVisible();
  });
});
