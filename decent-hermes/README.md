# @decentchat/hermes-bridge

[Hermes Agent](https://github.com/NousResearch/hermes-agent) integration for [DecentChat](https://decentchat.app) — P2P encrypted chat over WebRTC.

Lets your Hermes agent send and receive messages on DecentChat workspaces, with optional voice (speech-to-text in, text-to-speech out via huddle calls).

Ships as a **Hermes plugin** — a self-contained directory you drop into `~/.hermes/plugins/`. No patching of Hermes core, no launchd watcher, nothing to re-apply after `hermes update`. The plugin registers a gateway platform adapter (and a semantic-search tool) through Hermes' public plugin API.

---

## AI-assisted setup

You can hand this README directly to your AI agent and it will install everything for you.

**How:** Copy the URL of this page (or paste its contents) into a chat with your Hermes agent and say:

> "Follow the instructions in this README to install the DecentChat plugin for yourself."

The agent will walk through each step below, ask you for the things it needs (seed phrase, invite URL), install the plugin, enable it, and verify it joined your workspace before finishing.

---

## Prerequisites

- [Hermes Agent](https://github.com/NousResearch/hermes-agent) installed (standard layout at `~/.hermes/`)
- [Node.js](https://nodejs.org) ≥ 18 (the bridge is a Node subprocess)
- macOS or Linux
- [Bun](https://bun.sh) — only needed if you want to rebuild the bridge from source

---

## Install

### Step 1 — Generate a seed phrase

Your agent's DecentChat identity is a 12-word seed phrase. Generate one:

```bash
cd ~/Projects/decent-chat  # or wherever the decent-chat monorepo lives
bun -e "import { SeedPhraseManager } from './decent-protocol/src/index.ts'; const m = new SeedPhraseManager(); const { mnemonic } = m.generate(); console.log(mnemonic);"
```

**Save the output.** This is your agent's permanent identity — treat it like a password. If you lose it you lose the identity.

> **Agent note:** Ask the user if they want to generate a new seed phrase or provide an existing one. If generating, run the command above and show it to the user. Store it in 1Password or their preferred secret manager. Do not store it in plain text files.

### Step 2 — Install the plugin

Copy the `hermes-plugin/` directory from this package into your Hermes plugins folder as `decentchat`:

```bash
# From the monorepo:
cp -R ~/Projects/decent-chat/decent-hermes/hermes-plugin ~/.hermes/plugins/decentchat

# Or from an npm-installed copy:
# BRIDGE_PKG_DIR="$(npm root -g)/@decentchat/hermes-bridge"
# cp -R "$BRIDGE_PKG_DIR/hermes-plugin" ~/.hermes/plugins/decentchat
```

The plugin directory contains:

```
~/.hermes/plugins/decentchat/
├── plugin.yaml         # manifest (platform metadata + env var declarations)
├── __init__.py         # register(ctx) — wires the adapter + search tool into Hermes
├── adapter.py          # DecentChatAdapter (gateway platform adapter)
├── decentchat_rag.py   # local semantic-search index
├── search_tool.py      # the decentchat_search tool
└── bridge/             # bundled Node bridge (bridge.js + package.json)
```

The bridge's npm dependencies (`node-datachannel`, `better-sqlite3`, `express`, `opusscript`) are **not** bundled — the adapter runs `npm install` inside `bridge/` automatically on first connect, so you get prebuilds matched to your platform and Node version. (You can pre-install them yourself with `cd ~/.hermes/plugins/decentchat/bridge && npm install` if you prefer.)

### Step 3 — Enable the plugin

User-installed plugins are opt-in. Enable it:

```bash
hermes plugins enable decentchat
```

Confirm it's discovered and enabled:

```bash
hermes plugins list | grep decentchat
# decentchat   enabled   1.0.0   DecentChat P2P ...   user
```

> **Agent note:** Run `hermes plugins enable decentchat`. This adds `decentchat` to `plugins.enabled` in `~/.hermes/config.yaml`. Without this, a user-installed plugin will not load.

### Step 4 — Configure Hermes

Add the `decentchat` platform to `~/.hermes/config.yaml`:

```yaml
platforms:
  decentchat:
    enabled: true
    seed_phrase: "your twelve word seed phrase here"
    alias: "Your Bot Name"
    signaling_server: https://0.peerjs.com/
    invites: []        # fill in after getting an invite URL — see Step 5
    data_dir: /Users/yourname/.hermes/decentchat/data   # use absolute path, not ~/...
    bridge_port: 3001
```

> **Note:** Use an absolute path for `data_dir` — `~` is not expanded by the adapter. Replace `/Users/yourname` with your actual home directory (`echo $HOME`).

All of these keys can also be supplied via environment variables (`DECENTCHAT_SEED_PHRASE`, `DECENTCHAT_ALIAS`, `DECENTCHAT_INVITES`, `DECENTCHAT_SIGNALING_SERVER`, `DECENTCHAT_BRIDGE_PORT`, `DECENTCHAT_DATA_DIR`) — env vars take precedence over `config.yaml`.

Voice transcription replies call back into Hermes' local API server, so if you want voice, also enable it:

```yaml
  api_server:
    enabled: true
    port: 8642
```

> **Agent note:** Edit `~/.hermes/config.yaml`. Use the seed phrase from Step 1. Set `alias` to something recognisable. Leave `invites` empty for now. The plugin's `apply_yaml_config_fn` hook moves these top-level keys into the adapter's config automatically — no `extra:` block needed.

### Step 5 — Get an invite URL and join a workspace

Ask the user for a DecentChat workspace invite URL — from the DecentChat web client at [decentchat.app](https://decentchat.app) (open a workspace → Settings → Invite). Invite URLs look like `decent://invite/...` or `https://decentchat.app/join/...`.

Add it to the `invites` list in `~/.hermes/config.yaml`:

```yaml
invites:
  - "decent://invite/..."
```

The bridge joins the workspace on the next gateway start.

> **Agent note:** Ask: "Please share the DecentChat invite URL for the workspace you want me to join (web client → workspace Settings → Invite)." Add it to `invites`, then proceed to Step 6.

### Step 6 — Allow DecentChat peers

Add to `~/.hermes/.env` so the gateway accepts messages from DecentChat peers:

```
DECENTCHAT_ALLOW_ALL_USERS=true
```

DecentChat access is already gated by workspace invites, so `allow_all` is safe here. Alternatively set `DECENTCHAT_ALLOWED_USERS=peer_id1,peer_id2` to restrict to specific peer IDs.

> **Agent note:** Run `echo "DECENTCHAT_ALLOW_ALL_USERS=true" >> ~/.hermes/.env`. Without this, incoming DecentChat messages are silently dropped.

### Step 7 — Restart the Hermes gateway

```bash
hermes gateway restart
# or if running as a launchd service:
# launchctl kickstart -k gui/$(id -u)/ai.hermes.gateway
```

### Step 8 — Verify

Watch the gateway log — you want to see `✓ decentchat connected`:

```bash
hermes logs --follow | grep -i decentchat
```

Then check the bridge health endpoint:

```bash
curl -s http://127.0.0.1:3001/health
# Expected: {"status":"connected","connected":true,"alias":"Your Bot Name"}
```

Send a message to the bot from the DecentChat web client — it should respond.

> **Note on historical messages:** On first connection the bridge pulls message history from peers but only surfaces messages sent *after* the bridge started, so the agent isn't flooded with old context on startup. Earlier messages are stored locally and used as context but won't trigger responses.

> **Agent note:** Confirm `✓ decentchat connected` in the gateway log and `connected: true` from `/health`. Then ask the user to send a test message and confirm a reply. If no response, check `~/.hermes/logs/gateway.log` and the bridge log at `<data_dir>/../bridge.log`.

---

## Configuration reference

| Key | Default | Description |
|-----|---------|-------------|
| `seed_phrase` | required | 12-word DecentChat mnemonic (BIP39 wordlist, DecentChat-specific checksum — *not* BIP39-interoperable) |
| `alias` | `Hermes Agent` | Display name in DecentChat |
| `signaling_server` | `https://0.peerjs.com/` | PeerJS signaling server |
| `invites` | `[]` | Invite URLs to auto-join on startup |
| `data_dir` | `~/.hermes/decentchat/data` | Peer state and message storage |
| `bridge_port` | `3001` | Local HTTP port for the bridge process |
| `conversation_window_minutes` | `10` | After the bot's last exchange in a channel, keep replying to non-mention posts there for this many minutes (sliding; a fresh @mention re-arms it; `0` = mention/thread only) |
| `bridge_script` | bundled | Path to `bridge.js` (override only if relocating the bridge) |

Every key above has an env-var equivalent (`DECENTCHAT_<KEY>`); env vars win over `config.yaml`. The `decentchat_search` semantic-search tool uses a local Ollama embedding model — set `OLLAMA_BASE_URL` (default `http://127.0.0.1:11434`) if your Ollama runs elsewhere.

### Voice (huddle) settings

Enable voice calls — the bridge transcribes speech to text (via Whisper or cloud STT), sends it through the Hermes agent, and speaks the reply back using TTS.

```yaml
platforms:
  decentchat:
    enabled: true
    seed_phrase: "..."
    stt_engine: whisper-cpp        # whisper-cpp | openai | groq | gemini
    tts_engine: elevenlabs         # elevenlabs | gemini
    tts_api_key: "your-tts-api-key"   # pragma: allowlist secret
    tts_voice: "EXAVITQu4vr4xnSDxMaL"   # ElevenLabs voice ID
    # stt_api_key only needed for cloud STT (openai/groq/gemini)  # pragma: allowlist secret
```

For voice you also need the `api_server` platform enabled (it's the callback endpoint for voice transcription replies).

---

## How the plugin works

The plugin is loaded by Hermes' plugin system at gateway startup. Its `register(ctx)` entry point calls `ctx.register_platform(...)`, which wires the DecentChat adapter into the gateway with **zero changes to Hermes core code** — adapter creation, config parsing, user authorization, cron delivery, send routing, system-prompt hints, and setup UI are all handled by the platform registry from the metadata supplied in that one call. The `decentchat` platform name resolves through Hermes' dynamic `Platform` enum, so no core enum edits are required.

The bridge itself is a standalone Node.js process that connects to the DecentChat P2P network via WebRTC and exposes a local HTTP API (default port 3001). The Python adapter (`adapter.py`) long-polls that API for inbound messages and POSTs replies; it also supervises the bridge subprocess with a watchdog that respawns it if it exits.

Because everything lives under `~/.hermes/plugins/decentchat/` and touches no upstream files, **`hermes update` can never break it** — there is no patch to drift and nothing to re-apply.

> Earlier versions of this integration shipped as a git patch against hermes-agent plus a launchd watcher that re-applied it after every update. That approach broke whenever Hermes core drifted. The plugin model replaces it entirely; if you have leftovers from the old approach, see *Migrating from the patch* below.

---

## Updating the bridge

When you pull a new version of this repo, rebuild the bridge and copy it into the installed plugin:

```bash
cd ~/Projects/decent-chat/decent-hermes
bun run build                                   # rebuilds dist/bridge.js
cp dist/bridge.js hermes-plugin/bridge/bridge.js
cp -R hermes-plugin/. ~/.hermes/plugins/decentchat/
hermes gateway restart
```

The adapter's watchdog will spawn the new bridge on restart. If the bridge's npm dependencies changed, delete `~/.hermes/plugins/decentchat/bridge/node_modules` so the adapter re-installs them on next connect.

---

## Migrating from the patch

If you previously installed the patch-based version, remove its machinery (the plugin replaces all of it):

```bash
# stop + remove the launchd watcher (macOS)
launchctl bootout gui/$(id -u)/com.decenthermes.patch 2>/dev/null || true
rm -f ~/Library/LaunchAgents/com.decenthermes.patch.plist

# retire the patch dir and any bridge it dropped into hermes-agent
rm -rf ~/.hermes/decent-hermes-patch
rm -rf ~/.hermes/hermes-agent/scripts/decentchat-bridge

# if the patch's core edits are still applied, reverse them, e.g.:
# cd ~/.hermes/hermes-agent && git apply --reverse ~/.hermes/decent-hermes-patch/decentchat.patch
# (or simply `git checkout` the affected core files — the plugin needs none of them)
```

Then follow the Install steps above.

---

## License

MIT
