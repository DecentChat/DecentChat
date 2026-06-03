/**
 * startupError — first-run / init failure recovery UI.
 *
 * Extracted from main.ts so the recovery surface (heading + retry / clear-data
 * actions) is unit-testable without importing the bootstrap side-effects of
 * main.ts. See startup-error.test.ts (ONB-IDB-FAIL-NOTEST): a blocked/failed
 * IndexedDB first-run must surface this UI instead of a stuck/blank welcome.
 */

import { isChunkLoadError, renderChunkLoadError } from './chunkLoadError';

export interface RenderStartupErrorOptions {
  doc?: Document;
  /** Invoked when the user taps "Retry". Defaults to window.location.reload(). */
  onRetry?: () => void;
  /** Clears local app data (IndexedDB, storage, caches, SWs). Defaults to the real implementation. */
  clearData?: () => Promise<void>;
  /** Confirm dialog before destructive clear. Defaults to window.confirm. */
  confirm?: (message: string) => boolean;
  /** Re-render after chunk-load classification. Defaults to renderChunkLoadError. */
  renderChunkLoad?: () => void;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Heuristic: does this error look like a storage/IndexedDB init failure
 * (private mode, quota, cross-tab version-change lock, open timeout)?
 */
export function isLikelyStorageInitIssue(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error || '')).toLowerCase();
  const code = (() => {
    if (!error || typeof error !== 'object' || !('code' in error)) return '';
    return String((error as any).code || '').toLowerCase();
  })();

  return code === 'blocked'
    || code === 'timeout'
    || msg.includes('indexeddb')
    || msg.includes('storage')
    || msg.includes('blocked')
    || msg.includes('versionchange')
    || msg.includes('another tab')
    || msg.includes('tabs/windows')
    || msg.includes('timed out opening');
}

async function deleteIndexedDb(name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error(`Failed deleting IndexedDB ${name}`));
    req.onblocked = () => reject(new Error(`IndexedDB ${name} is still open in another tab/window`));
  });
}

export async function clearLocalAppData(): Promise<void> {
  const dbNames = new Set<string>();

  if (typeof indexedDB.databases === 'function') {
    const dbs = await indexedDB.databases();
    for (const db of dbs) {
      if (db.name) dbNames.add(db.name);
    }
  }

  // Fallback for browsers without indexedDB.databases() support.
  dbNames.add('decent-protocol');
  dbNames.add('p2p-chat-keys');

  for (const dbName of dbNames) {
    await deleteIndexedDb(dbName);
  }

  localStorage.clear();
  sessionStorage.clear();

  if ('serviceWorker' in navigator) {
    const registrations = await navigator.serviceWorker.getRegistrations();
    for (const registration of registrations) {
      await registration.unregister();
    }
  }

  if ('caches' in window) {
    const cacheNames = await caches.keys();
    for (const name of cacheNames) {
      await caches.delete(name);
    }
  }
}

export function renderStartupError(error: unknown, options: RenderStartupErrorOptions = {}): void {
  const renderChunkLoad = options.renderChunkLoad ?? (() => renderChunkLoadError());
  if (isChunkLoadError(error)) {
    if (typeof console !== 'undefined') {
      console.warn('[DecentChat] Startup failed due to chunk-load error:', String((error as Error)?.message ?? error));
    }
    renderChunkLoad();
    return;
  }

  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  if (!doc) return;

  const err = error instanceof Error ? error : new Error(String(error));
  const storageIssue = isLikelyStorageInitIssue(err);

  const loading = doc.getElementById('loading');
  if (loading) (loading as HTMLElement).style.display = 'none';

  const app = doc.getElementById('app');
  if (!app) return;

  const guidance = storageIssue
    ? 'Local storage could not be opened. This is usually caused by another DecentChat tab/window or a stale IndexedDB connection after an update.'
    : 'DecentChat failed to initialize due to an unexpected startup error.';

  const nextStep = storageIssue
    ? 'First close other DecentChat tabs/windows, then retry. Only clear local data if retry still fails.'
    : 'Try reload first. If it keeps failing, clear local data as a last resort.';

  const safeMessage = escapeHtml(err.message || 'Unknown error');
  const safeStack = escapeHtml(err.stack || String(err));

  app.innerHTML = `
    <div style="display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;padding:20px;text-align:center;gap:16px;">
      <div style="font-size:64px;">⚠️</div>
      <h1 style="font-size:24px;font-weight:600;margin:0;">Failed to initialize</h1>
      <p style="max-width:640px;opacity:0.8;margin:0;line-height:1.45;">${guidance}</p>
      <p style="max-width:640px;font-size:14px;opacity:0.65;margin:0;line-height:1.45;">${nextStep}</p>
      <p style="max-width:640px;opacity:0.7;margin:0;font-size:13px;">${safeMessage}</p>
      <div style="display:flex;gap:12px;margin-top:8px;flex-wrap:wrap;justify-content:center;">
        <button id="retry-init-btn" style="padding:12px 24px;background:#6c5ce7;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;font-weight:600;">Retry</button>
        <button id="clear-storage-btn" style="padding:12px 24px;background:#e74c3c;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:14px;font-weight:600;">Clear Local Data & Reload (Last resort)</button>
      </div>
      <details style="max-width:760px;margin-top:10px;opacity:0.55;font-size:12px;text-align:left;">
        <summary style="cursor:pointer;user-select:none;">Technical details</summary>
        <pre style="margin-top:10px;padding:10px;background:rgba(0,0,0,0.2);border-radius:4px;overflow:auto;white-space:pre-wrap;">${safeStack}</pre>
      </details>
    </div>
  `;

  const onRetry = options.onRetry ?? (() => {
    if (typeof window !== 'undefined') window.location.reload();
  });
  doc.getElementById('retry-init-btn')?.addEventListener('click', onRetry);

  const clearData = options.clearData ?? clearLocalAppData;
  const confirmFn = options.confirm ?? ((message: string) =>
    typeof window !== 'undefined' ? window.confirm(message) : true);

  doc.getElementById('clear-storage-btn')?.addEventListener('click', async (event) => {
    const btn = event.currentTarget as HTMLButtonElement;
    const confirmed = confirmFn(
      'This will permanently remove local messages, settings, and cached data on this browser. Continue?',
    );
    if (!confirmed) return;

    const originalText = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Clearing…';

    try {
      await clearData();
      if (typeof window !== 'undefined') window.location.reload();
    } catch (clearError) {
      btn.disabled = false;
      btn.textContent = originalText;
      if (typeof alert !== 'undefined') {
        alert('Failed to clear storage: ' + (clearError as Error).message);
      }
    }
  });
}
