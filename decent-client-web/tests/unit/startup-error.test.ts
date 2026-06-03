/**
 * startup-error.test.ts — ONB-IDB-FAIL-NOTEST / ONB-ERR-01
 *
 * A failed/blocked IndexedDB first-run (private mode, quota, cross-tab lock)
 * must surface the recovery error UI (heading + retry/clear-data) instead of a
 * stuck/blank welcome. Mirrors chunk-load-error.test.ts's fake-DOM approach so
 * it runs under `bun test tests/unit/` (no Playwright/browser required).
 *
 * A parallel Playwright e2e spec (stubbing indexedDB.open to fail) lives at
 * tests/e2e/indexeddb-blocked-startup.spec.ts.
 */

import { describe, test, expect, mock } from 'bun:test';
import {
  isLikelyStorageInitIssue,
  renderStartupError,
} from '../../src/lib/utils/startupError';

class FakeElement {
  style: { display: string } = { display: '' };
  innerHTML = '';
  disabled = false;
  textContent: string | null = '';
  private listeners = new Map<string, Array<(event: any) => void>>();

  addEventListener(type: string, listener: (event: any) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  click(event: any = { currentTarget: this }): void {
    const handlers = this.listeners.get('click') ?? [];
    handlers.forEach((handler) => handler(event));
  }
}

class FakeDocument {
  constructor(private readonly elements: Record<string, FakeElement>) {}

  getElementById(id: string): FakeElement | null {
    return this.elements[id] ?? null;
  }
}

describe('isLikelyStorageInitIssue', () => {
  test('classifies blocked-code IndexedDB errors as storage issues', () => {
    const err = Object.assign(new Error('open failed'), { code: 'blocked' });
    expect(isLikelyStorageInitIssue(err)).toBe(true);
  });

  test('classifies an IndexedDB version-change / another-tab lock as a storage issue', () => {
    expect(isLikelyStorageInitIssue(new Error('IndexedDB is open in another tab'))).toBe(true);
    expect(isLikelyStorageInitIssue(new Error('versionchange transaction blocked'))).toBe(true);
    expect(isLikelyStorageInitIssue(new Error('timed out opening local storage'))).toBe(true);
  });

  test('does not misclassify ordinary errors', () => {
    expect(isLikelyStorageInitIssue(new Error('boom'))).toBe(false);
  });
});

describe('renderStartupError (ONB-IDB-FAIL recovery UI)', () => {
  function setup() {
    const loading = new FakeElement();
    const app = new FakeElement();
    const retryButton = new FakeElement();
    const clearButton = new FakeElement();
    const doc = new FakeDocument({
      loading,
      app,
      'retry-init-btn': retryButton,
      'clear-storage-btn': clearButton,
    });
    return { loading, app, retryButton, clearButton, doc };
  }

  test('a blocked IndexedDB first-run surfaces the recovery UI (heading + retry + clear-data)', () => {
    const { loading, app, retryButton, clearButton, doc } = setup();
    const idbError = Object.assign(new Error('IndexedDB open blocked by another tab'), { code: 'blocked' });

    renderStartupError(idbError, {
      doc: doc as unknown as Document,
      onRetry: () => {},
      clearData: async () => {},
      confirm: () => true,
      renderChunkLoad: () => {},
    });

    // The blank/stuck loading splash is hidden...
    expect(loading.style.display).toBe('none');
    // ...and the recovery surface is shown with the expected heading + actions.
    expect(app.innerHTML).toContain('Failed to initialize');
    expect(app.innerHTML).toContain('Retry');
    expect(app.innerHTML).toContain('Clear Local Data');
    // Storage-specific guidance, not the generic fallback.
    expect(app.innerHTML).toContain('Local storage could not be opened');
    expect(retryButton).toBeDefined();
    expect(clearButton).toBeDefined();
  });

  test('Retry button invokes the retry callback', () => {
    const { retryButton, doc } = setup();
    const onRetry = mock(() => {});

    renderStartupError(new Error('IndexedDB blocked'), {
      doc: doc as unknown as Document,
      onRetry,
      clearData: async () => {},
      confirm: () => true,
      renderChunkLoad: () => {},
    });

    retryButton.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  test('Clear-data button runs the clear callback after confirmation', async () => {
    const { clearButton, doc } = setup();
    const clearData = mock(async () => {});

    renderStartupError(new Error('IndexedDB blocked'), {
      doc: doc as unknown as Document,
      onRetry: () => {},
      clearData,
      confirm: () => true,
      renderChunkLoad: () => {},
    });

    clearButton.click({ currentTarget: clearButton });
    // Allow the async click handler to run.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(clearData).toHaveBeenCalledTimes(1);
  });

  test('Clear-data is skipped when the user cancels the confirm dialog', async () => {
    const { clearButton, doc } = setup();
    const clearData = mock(async () => {});

    renderStartupError(new Error('IndexedDB blocked'), {
      doc: doc as unknown as Document,
      onRetry: () => {},
      clearData,
      confirm: () => false,
      renderChunkLoad: () => {},
    });

    clearButton.click({ currentTarget: clearButton });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(clearData).toHaveBeenCalledTimes(0);
  });

  test('a chunk-load startup error defers to the chunk-load UI instead', () => {
    const { app, doc } = setup();
    const renderChunkLoad = mock(() => {});

    renderStartupError(new Error('Failed to fetch dynamically imported module'), {
      doc: doc as unknown as Document,
      renderChunkLoad,
    });

    expect(renderChunkLoad).toHaveBeenCalledTimes(1);
    // Did not render the storage-init recovery surface.
    expect(app.innerHTML).toBe('');
  });
});
