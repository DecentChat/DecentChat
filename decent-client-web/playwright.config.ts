import { defineConfig } from '@playwright/test';
import { randomUUID } from 'node:crypto';

// ── Port derivation ───────────────────────────────────────────────────────────
// Ports are derived from a per-run base so concurrent Playwright runs (e.g. CI
// matrix legs, or a local run alongside CI) never collide on a fixed port.
// Explicit PW_WEB_PORT / PW_SIGNAL_PORT still win for callers that pin a port
// (the at-runtime signaling-port readers in integration.spec.ts rely on this).
const DEFAULT_WORKERS = process.env.CI ? 2 : 1;
const WORKERS = Number(process.env.PW_WORKERS || String(DEFAULT_WORKERS));

const WEB_PORT_BASE = Number(process.env.PW_WEB_PORT_BASE || '46173');
const SIGNAL_PORT_BASE = Number(process.env.PW_SIGNAL_PORT_BASE || '9000');
// Spread the per-run offset so the web/signal windows for parallel runs don't overlap.
const RUN_OFFSET = process.env.PW_REUSE_SERVER === '1'
  ? 0
  : Number(process.env.PW_PORT_OFFSET || String((process.pid % 50) * 4));
const SIGNAL_PORT = Number(process.env.PW_SIGNAL_PORT || String(SIGNAL_PORT_BASE + RUN_OFFSET));
const WEB_PORT = Number(process.env.PW_WEB_PORT || String(WEB_PORT_BASE + RUN_OFFSET));

const TEST_SCOPE = process.env.PW_SCOPE || 'all';
const E2E_SCOPE = TEST_SCOPE === 'e2e';
const INTEGRATION_SCOPE = TEST_SCOPE === 'integration';
const REUSE_EXISTING_SERVER = process.env.PW_REUSE_SERVER === '1';
const SIGNAL_RUN_KEY = process.env.PW_SIGNAL_RUN_KEY || randomUUID();

// Firefox is a curated smoke tier (onboarding/join only) gated to CI nightly so we
// don't pay ~100s re-running the full chromium block twice on every push.
const RUN_FIREFOX = process.env.PW_FIREFOX === '1' || process.env.PW_NIGHTLY === '1';
const FIREFOX_SMOKE_MATCH = [
  '**/onboarding*.spec.ts',
  '**/seed-generate-import.spec.ts',
  '**/seed-restore.spec.ts',
  '**/routing-bootstrap.spec.ts',
];

process.env.PW_SIGNAL_PORT = String(SIGNAL_PORT);
process.env.PW_WEB_PORT = String(WEB_PORT);
process.env.PW_SIGNAL_RUN_KEY = SIGNAL_RUN_KEY;

export default defineConfig({
  globalSetup: './tests/playwright/global-setup.ts',
  globalTeardown: './tests/playwright/global-teardown.ts',
  testDir: E2E_SCOPE ? './tests/e2e' : INTEGRATION_SCOPE ? './tests/integration' : './tests',
  testMatch: '**/*.spec.ts',
  testIgnore: [
    '**/*.live-smoke.spec.ts',
    '**/p2p-live.spec.ts',
    '**/production-test.spec.ts',
    '**/integration/capability-peer-failure.spec.ts',
    '**/integration/presence-slices.spec.ts',
    '**/integration/public-channel-fanout.spec.ts',
    '**/integration/public-workspace-mixed-client.spec.ts',
    ...(E2E_SCOPE
      ? [
          '**/sync-reliability.spec.ts',
          '**/qr-transfer-mobile-sync.spec.ts',
          '**/huddle-real-bot.spec.ts',
          '**/huddle-audio-debug.spec.ts',
          '**/huddle-three-peers.spec.ts',
          '**/live-delivery-debug.spec.ts',
        ]
      : []),
    ...(INTEGRATION_SCOPE
      ? [
          '**/messaging.spec.ts',
          '**/multi-device-negentropy-sync.spec.ts',
          '**/multi-user.spec.ts',
          '**/partial-mesh-observability.spec.ts',
          // qr-transfer-sync is slow/flaky under the integration tier (3min timeout);
          // keep it ignored here (it still runs under the `all` scope) until deflaked.
          '**/qr-transfer-sync.spec.ts',
          '**/threads.spec.ts',
        ]
      : []),
  ],
  timeout: 30000,
  retries: 0,
  workers: WORKERS,
  // WebRTC-heavy integration specs contend on shared transport/relay resources and
  // fail under intra-run parallelism (verified: webrtc-transport passes serially but
  // fails concurrently), so keep file-level parallelism off here. The per-run port
  // derivation above still prevents collisions BETWEEN concurrent runs/CI legs.
  fullyParallel: false,
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    headless: true,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `VITE_SIGNAL_PORT=${SIGNAL_PORT} ./node_modules/.bin/vite --host 127.0.0.1 --port ${WEB_PORT}`,
    port: WEB_PORT,
    timeout: 90000,
    reuseExistingServer: REUSE_EXISTING_SERVER,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        browserName: 'chromium',
        // Headless Chromium obfuscates local ICE host candidates behind mDNS
        // `*.local` hostnames, which don't resolve in the test environment — so a
        // real WebRTC handshake between two browser contexts never completes
        // (multi-user-helpers tests hang at "Online — 1"). Exposing local IPs lets
        // the loopback host candidates connect.
        launchOptions: {
          args: ['--disable-features=WebRtcHideLocalIpsWithMdns'],
        },
      },
    },
    ...(RUN_FIREFOX
      ? [
          {
            name: 'firefox',
            testMatch: FIREFOX_SMOKE_MATCH,
            use: { browserName: 'firefox' as const },
          },
        ]
      : []),
  ],
});
