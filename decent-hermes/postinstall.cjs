#!/usr/bin/env node
/**
 * postinstall.cjs — install the DecentChat Hermes *plugin* for the user.
 *
 * Runs after `npm/bun install @decentchat/hermes-bridge`. Does two things:
 *
 *   1. Sanity-checks that node-datachannel's native binary loaded. Prints
 *      actionable fix instructions if not (non-fatal).
 *
 *   2. Copies the bundled `hermes-plugin/` directory to
 *      ~/.hermes/plugins/decentchat/ so Hermes can discover it.
 *
 * It deliberately does NOT:
 *   - patch hermes-agent (the old model — replaced by the plugin system)
 *   - install a launchd watcher (no patch to re-apply)
 *   - enable the plugin (user plugins are opt-in; the user runs
 *     `hermes plugins enable decentchat` — we just print the reminder)
 *
 * Exits 0 even on non-fatal failures so `npm install` doesn't abort.
 */

"use strict";

const fs   = require("fs");
const path = require("path");
const os   = require("os");

function log(msg) {
  console.log(`[decent-hermes postinstall] ${msg}`);
}

// ─── 1. Native binary sanity check ──────────────────────────────────────────
try {
  require("node-datachannel");
} catch (e) {
  const msg = e && e.message ? e.message : String(e);
  console.error("");
  console.error("  ╔══════════════════════════════════════════════════════════╗");
  console.error("  ║  node-datachannel native binary failed to load.          ║");
  console.error("  ║  The DecentChat bridge needs this for P2P connections.   ║");
  console.error("  ╚══════════════════════════════════════════════════════════╝");
  console.error("");
  console.error("  Error: " + msg);
  console.error("");
  console.error("  The plugin's bridge installs its own deps on first run, so this");
  console.error("  is usually harmless here. If the bridge fails to start later, try:");
  console.error("    cd ~/.hermes/plugins/decentchat/bridge && npm install");
  console.error("");
}

// ─── 2. Install the plugin into ~/.hermes/plugins/decentchat/ ───────────────
const HOME         = os.homedir();
const HERMES_HOME  = path.join(HOME, ".hermes");
const PLUGINS_DIR  = path.join(HERMES_HOME, "plugins");
const PLUGIN_DEST  = path.join(PLUGINS_DIR, "decentchat");
const PLUGIN_SRC   = path.join(__dirname, "hermes-plugin");

if (!fs.existsSync(HERMES_HOME)) {
  log(`Hermes not found at ${HERMES_HOME}.`);
  log("Install Hermes first (https://github.com/NousResearch/hermes-agent), then re-run:");
  log("  npm rebuild @decentchat/hermes-bridge");
  log("Skipping plugin install.");
  process.exit(0);
}

if (!fs.existsSync(PLUGIN_SRC)) {
  log(`Plugin source not bundled at ${PLUGIN_SRC} — nothing to install.`);
  process.exit(0);
}

try {
  fs.mkdirSync(PLUGIN_DEST, { recursive: true });
  // Recursive copy of the plugin dir (Node >= 16.7 has fs.cpSync).
  fs.cpSync(PLUGIN_SRC, PLUGIN_DEST, { recursive: true });
  log(`Plugin installed to ${PLUGIN_DEST}`);
} catch (e) {
  log(`Failed to copy plugin files: ${e.message}`);
  log("Install manually:");
  log(`  cp -R "${PLUGIN_SRC}" "${PLUGIN_DEST}"`);
  process.exit(0);
}

// ─── 3. Next-steps reminder (we do NOT auto-enable; plugins are opt-in) ─────
log("");
log("✅ DecentChat plugin installed.");
log("");
log("   Next steps:");
log("     1. Enable it:        hermes plugins enable decentchat");
log("     2. Configure it:     add a `platforms.decentchat:` block to");
log("                          ~/.hermes/config.yaml (seed_phrase, alias, invites)");
log("     3. Allow peers:      echo 'DECENTCHAT_ALLOW_ALL_USERS=true' >> ~/.hermes/.env");
log("     4. Restart gateway:  hermes gateway restart");
log("");
log("   Full guide: the README in this package (hand it to your Hermes agent).");

process.exit(0);
