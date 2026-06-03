<!--
  WelcomePage.svelte — Landing/onboarding page.
  Replaces renderWelcome() from UIRenderer.
-->
<script lang="ts">
  import { toast } from '../shared/Toast.svelte';
  import { copyToClipboard } from '../../utils/clipboard';

  interface Props {
    myPeerId: string;
    hasWorkspace: boolean;
    onCreateWorkspace: () => void;
    onJoinWorkspace: () => void;
    onRestoreSeed: () => void;
    onInstallAiTeam?: () => void;
  }

  let {
    myPeerId,
    hasWorkspace,
    onCreateWorkspace,
    onJoinWorkspace,
    onRestoreSeed,
    onInstallAiTeam,
  }: Props = $props();

  const isAppLikeRoute = typeof window !== 'undefined' && (window.location.pathname === '/app' || window.location.pathname.startsWith('/app/'));
  const createWorkspaceNavLabel = 'Create private group';
  const createWorkspaceHeroLabel = 'Create private group →';
  const createWorkspaceClarifier = 'Your private group is created in your browser.';
  const donationAddresses = [
    {
      ticker: 'BTC',
      name: 'Bitcoin',
      icon: '/icons/tokens/bitcoin.svg',
      address: 'bc1qj7rf9vc0nvk8maux6gc6dwzpelj2d3ck0krlm7',
    },
    {
      ticker: 'LTC',
      name: 'Litecoin',
      icon: '/icons/tokens/litecoin.svg',
      address: 'ltc1qjhsl7eztls8l557vrtmhlm4g86hlql2qq4x5jz',
    },
    {
      ticker: 'ETH',
      name: 'Ethereum',
      icon: '/icons/tokens/ethereum.svg',
      address: '0x33e98006401fE7298a255f5890380403e57cdf67',
    },
    {
      ticker: 'XMR',
      name: 'Monero',
      icon: '/icons/tokens/monero.svg',
      address: '42uEmNUt3Jp5qNpP8sg2rQf45eNEthvMadZutxT6z2eR3opSZepkN93cQ5wxdstyA2MfkyRjB93tgis6a5DBhqgh3u8PnZh',
    },
    {
      ticker: 'ZEC',
      name: 'Zcash',
      icon: '/icons/tokens/zcash.svg',
      address: 'u1deqeprze5jdwz2ywmr3q9kmgdf4vel5shr8jeamm9upvrjlc08yqx55a0w2zq2kggaa4e7ctymw3nthqdv329l6vygypqd9228r9628y70anfk78mj9tld4hrjsh9zrlq7ekth6q23zhjlw7tsdrvsvcx53ggsclmuk6q7wl3cht9m5p',
    },
  ] as const;

  function handleCreate() {
    if (!isAppLikeRoute) {
      sessionStorage.setItem('decent:welcomeAction', 'create');
      window.location.assign('/app');
      return;
    }
    onCreateWorkspace();
  }

  function handleJoin() {
    if (!isAppLikeRoute) {
      sessionStorage.setItem('decent:welcomeAction', 'join');
      window.location.assign('/app');
      return;
    }
    onJoinWorkspace();
  }

  function handleOpenApp() {
    window.location.assign('/app');
  }

  async function copyPeerId() {
    const copied = await copyToClipboard(myPeerId);
    if (copied) {
      toast('Peer ID copied!');
    } else {
      toast('Copy failed — check browser clipboard permission.');
    }
  }

  async function copyDonationAddress(name: string, address: string) {
    const copied = await copyToClipboard(address);
    if (copied) {
      toast(`${name} address copied!`);
    } else {
      toast('Copy failed — check browser clipboard permission.');
    }
  }
</script>

<div class="landing-page">
  <!-- ── Sticky Nav ── -->
  <nav class="landing-nav">
    <div class="landing-nav-inner">
      <div class="landing-nav-brand">
        <img src="/icons/logo-v2-light.png" alt="Deci" class="landing-nav-logo" />
        <span class="landing-nav-name">DecentChat</span>
      </div>
      <div class="landing-nav-actions">
        <a class="landing-nav-join-link" href="https://github.com/DecentChat/DecentChat" target="_blank" rel="noopener">GitHub</a>
        <button class="landing-nav-join-link" id="join-ws-btn-nav" onclick={handleJoin}>Join with invite</button>
        {#if hasWorkspace}
          <button class="btn-primary btn-sm" id="open-app-btn-nav" onclick={handleOpenApp}>Open App</button>
        {:else}
          <button class="btn-primary btn-sm" id="create-ws-btn-nav" onclick={handleCreate}>{createWorkspaceNavLabel}</button>
        {/if}
      </div>
    </div>
  </nav>

  <!-- ── Hero ── -->
  <section class="lp-hero">
    <div class="lp-hero-inner">
      <div class="lp-hero-badge">🔒 Private group chat · No signup required</div>
      <h1 class="lp-hero-title">Start private chat<br>without giving up control.</h1>
      <p class="lp-hero-sub">
        Create your own private group in seconds. Invite people with a link.
        <strong>Messages stay encrypted between members and are never stored on DecentChat servers.</strong>
      </p>
      <div class="lp-hero-actions">
        {#if hasWorkspace}
          <button class="btn-primary btn-lg" id="open-app-btn" onclick={handleOpenApp}>Open App →</button>
        {:else}
          <button class="btn-primary btn-lg" id="create-ws-btn" onclick={handleCreate}>{createWorkspaceHeroLabel}</button>
        {/if}
        {#if hasWorkspace && isAppLikeRoute && onInstallAiTeam}
          <button class="btn-secondary btn-lg" id="welcome-add-ai-team-btn" onclick={onInstallAiTeam}>Add AI Team</button>
        {/if}
      </div>
      <p class="lp-hero-path-note">
        Have an invite?
        <button class="lp-inline-link" id="join-ws-btn" onclick={handleJoin}>Join with invite →</button>
      </p>
      <p class="lp-hero-note">No signup · No phone number · {createWorkspaceClarifier}</p>
    </div>
    <div class="lp-hero-mascot">
      <img src="/icons/logo-v2-light.png" alt="Deci the DecentChat mascot" class="hero-deci" />
    </div>
  </section>

  <!-- ── Problem banner ── -->
  <section class="lp-problem">
    <div class="lp-container">
      <div class="lp-problem-grid">
        <div class="lp-problem-item">
          <span class="lp-problem-icon">📡</span>
          <strong>WhatsApp</strong> — owned by Meta, messages on their servers
        </div>
        <div class="lp-problem-item">
          <span class="lp-problem-icon">🕵️</span>
          <strong>Telegram</strong> — not E2E by default, cloud stored
        </div>
        <div class="lp-problem-item">
          <span class="lp-problem-item-highlight">✅</span>
          <strong>DecentChat</strong> — no message storage, zero data collected
        </div>
      </div>
    </div>
  </section>

  <!-- ── How it works ── -->
  <section class="lp-how">
    <div class="lp-container">
      <h2 class="lp-section-title">How it works</h2>
      <p class="lp-section-sub">Two steps. No signup required.</p>
      <div class="lp-steps">
        <div class="lp-step">
          <div class="lp-step-num">1</div>
          <div class="lp-step-content">
            <h3>Start your private group in one click</h3>
            <p>If someone invited you, paste the invite code to join instead. Your secure seed identity is generated automatically in your browser.</p>
          </div>
        </div>
        <div class="lp-step-arrow">→</div>
        <div class="lp-step">
          <div class="lp-step-num">2</div>
          <div class="lp-step-content">
            <h3>Chat with total privacy</h3>
            <p>Messages are encrypted before leaving your device using Signal's Double Ratchet. A lightweight signaling server helps peers connect, but it never sees or stores your messages.</p>
          </div>
        </div>
      </div>
    </div>
  </section>

  <!-- ── Features ── -->
  <section class="lp-features">
    <div class="lp-container">
      <h2 class="lp-section-title">Everything you need.<br>Nothing you don't.</h2>
      <div class="lp-features-grid">
        <div class="lp-feature-card">
          <div class="lp-feature-icon">🔒</div>
          <h3>Double Ratchet E2E</h3>
          <p>Same encryption protocol as Signal. Keys rotate with every single message — past messages stay private forever, even if keys are compromised.</p>
        </div>
        <div class="lp-feature-card">
          <div class="lp-feature-icon">🌐</div>
          <h3>True P2P — No Server</h3>
          <p>WebRTC peer-to-peer data channels. A tiny signaling server helps peers find each other, then disappears. Like BitTorrent, but for private chat.</p>
        </div>
        <div class="lp-feature-card">
          <div class="lp-feature-icon">🔑</div>
          <h3>Seed Phrase Identity</h3>
          <p>12 words = your permanent identity. Works on any device. Back it up on paper. No company, no cloud, no way to lock you out of your own account.</p>
        </div>
        <div class="lp-feature-card">
          <div class="lp-feature-icon">💬</div>
          <h3>Full-Featured Chat</h3>
          <p>Workspaces, channels, DMs, threads, reactions, file sharing, search, slash commands — everything Slack has, with none of the surveillance.</p>
        </div>
        <div class="lp-feature-card">
          <div class="lp-feature-icon">📱</div>
          <h3>Install Anywhere</h3>
          <p>Progressive Web App — install from any browser on any device. iOS, Android, desktop. No app store, no permissions you didn't ask for.</p>
        </div>
        <div class="lp-feature-card">
          <div class="lp-feature-icon">⚡</div>
          <h3>Offline-First Sync</h3>
          <p>Messages queue when offline and sync when peers reconnect using CRDTs and Negentropy set reconciliation. No message ever gets lost.</p>
        </div>
        <div class="lp-feature-card lp-feature-card--highlight">
          <div class="lp-feature-icon">🪪</div>
          <h3>No ID. No Face Scan. Ever.</h3>
          <p>While Discord now requires a government ID or face scan to access their platform, DecentChat requires nothing. No email, no phone, no identity checks — just 12 words that only you control.</p>
        </div>
      </div>
    </div>
  </section>

  <!-- ── Comparison ── -->
  <section class="lp-compare">
    <div class="lp-container">
      <h2 class="lp-section-title">The honest comparison</h2>
      <table class="lp-compare-table" aria-label="Feature comparison: traditional chat apps vs DecentChat">
        <thead>
          <tr class="lp-compare-header">
            <th scope="col">Feature</th>
            <th scope="col">Discord / WhatsApp / Telegram</th>
            <th scope="col" class="lp-compare-us">DecentChat 🐙</th>
          </tr>
        </thead>
        <tbody>
          <tr class="lp-compare-row">
            <td>Messages stored on servers</td>
            <td class="bad">✓ Yes</td>
            <td class="good">✗ Never</td>
          </tr>
          <tr class="lp-compare-row">
            <td>Requires phone / email</td>
            <td class="bad">✓ Required</td>
            <td class="good">✗ None needed</td>
          </tr>
          <tr class="lp-compare-row">
            <td>ID or face scan to access</td>
            <td class="bad">✓ Discord requires it now</td>
            <td class="good">✗ Never</td>
          </tr>
          <tr class="lp-compare-row">
            <td>End-to-end encrypted by default</td>
            <td class="mid">⚠️ Partial</td>
            <td class="good">✓ Always</td>
          </tr>
          <tr class="lp-compare-row">
            <td>Can be legally subpoenaed</td>
            <td class="bad">✓ Yes</td>
            <td class="good">✗ Nothing to hand over</td>
          </tr>
          <tr class="lp-compare-row">
            <td>Survives company going bust</td>
            <td class="bad">✗ App dies too</td>
            <td class="good">✓ Protocol lives forever</td>
          </tr>
          <tr class="lp-compare-row">
            <td>Forward secrecy</td>
            <td class="mid">⚠️ Sometimes</td>
            <td class="good">✓ Every message</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>

  <!-- ── Tech stack ── -->
  <section class="lp-tech">
    <div class="lp-container">
      <h2 class="lp-section-title">Built on proven technology</h2>
      <div class="lp-tech-pills">
        <span class="lp-tech-pill">Signal's Double Ratchet</span>
        <span class="lp-tech-pill">WebRTC P2P</span>
        <span class="lp-tech-pill">12-Word Seed Phrases</span>
        <span class="lp-tech-pill">AES-GCM-256</span>
        <span class="lp-tech-pill">ECDH P-256</span>
        <span class="lp-tech-pill">CRDTs + Vector Clocks</span>
        <span class="lp-tech-pill">Negentropy Set Sync</span>
        <span class="lp-tech-pill">IndexedDB Persistence</span>
        <span class="lp-tech-pill">Service Worker PWA</span>
      </div>
    </div>
  </section>

  <!-- ── Support / sponsorship ── -->
  <section class="lp-support">
    <div class="lp-container">
      <div class="lp-support-header">
        <div class="lp-hero-badge">⚡ Community funded</div>
        <h2 class="lp-section-title">Sponsor DecentChat</h2>
        <p class="lp-section-sub">
          If DecentChat is useful to you and you want to help fund development,
          protocol work, and infrastructure, donations are welcome.
        </p>
      </div>
      <div class="lp-support-grid">
        {#each donationAddresses as donation}
          <article class="lp-support-card lp-support-card--{donation.ticker.toLowerCase()}">
            <div class="lp-support-card-top">
              <div class="lp-support-identity">
                <div class="lp-token-icon" aria-hidden="true">
                  <img src={donation.icon} alt="" loading="lazy" />
                </div>
                <div>
                  <div class="lp-support-ticker">{donation.ticker}</div>
                  <h3>{donation.name}</h3>
                  <p class="lp-support-network">Native address</p>
                </div>
              </div>
              <button
                class="lp-copy-btn"
                type="button"
                aria-label={`Copy ${donation.name} donation address`}
                onclick={() => copyDonationAddress(donation.name, donation.address)}
              >
                Copy address
              </button>
            </div>
            <code class="lp-support-address">{donation.address}</code>
          </article>
        {/each}
      </div>
      <p class="lp-support-note">Direct crypto donations only for now. No token, no ICO, no VC gatekeepers.</p>
    </div>
  </section>

  <!-- ── Final CTA ── -->
  <section class="lp-final-cta">
    <div class="lp-container">
      <img src="/icons/logo-v2-light.png" alt="Deci" class="lp-cta-mascot" />
      <h2>Your conversations.<br>Your keys. Your rules.</h2>
      <p>Start in 10 seconds. No signup. No credit card. No catch.</p>
      <div class="lp-hero-actions" style="justify-content:center; margin-top: 24px;">
        {#if hasWorkspace}
          <button class="btn-primary btn-lg" id="open-app-btn-2" onclick={handleOpenApp}>Open App →</button>
        {:else}
          <button class="btn-primary btn-lg" id="create-ws-btn-2" onclick={handleCreate}>{createWorkspaceHeroLabel}</button>
        {/if}
      </div>
      <p class="lp-final-join-note">
        Have an invite?
        <button class="lp-inline-link" id="join-ws-btn-2" onclick={handleJoin}>Join with invite →</button>
      </p>
      <p class="lp-restore-hint">
        Already have a seed phrase?
        <button class="restore-link-btn" id="restore-identity-btn" onclick={onRestoreSeed}>Restore from seed phrase →</button>
      </p>
    </div>
  </section>

  <!-- ── Footer ── -->
  <footer class="lp-footer">
    <div class="lp-container">
      <div class="lp-footer-inner">
        <div class="lp-footer-brand">
          <img src="/icons/logo-v2-light.png" alt="Deci" style="width:24px;height:24px;margin-right:8px;" />
          <strong>DecentChat</strong>
        </div>
        <p class="lp-footer-note">Open protocol · No tracking · No ads · Built with ❤️ and WebRTC</p>
        <p class="lp-footer-peer">
          Your anonymous ID:
          <button type="button" class="peer-id-copy-btn" id="welcome-peer-id" title="Click to copy" onclick={copyPeerId}><code>{myPeerId.slice(0, 20)}…</code></button>
        </p>
      </div>
    </div>
  </footer>
</div>
