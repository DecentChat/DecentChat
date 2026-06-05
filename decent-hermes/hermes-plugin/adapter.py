"""
DecentChat platform adapter.

DecentChat is a P2P end-to-end encrypted chat network.  This adapter
communicates with a local Node.js bridge subprocess that handles the
DecentChat protocol.  The bridge exposes a simple HTTP API on a
configurable port (default 3001).

Architecture:
  Python adapter  ←→  HTTP  ←→  bridge.js  ←→  DecentChat P2P network

Voice flow:
  Peer sends voice → bridge does STT → adapter receives text message →
  agent replies → adapter calls POST /send with voice:true →
  bridge does TTS → peer receives audio
"""

import asyncio
import json
import logging
import os
import platform as _platform_mod
import subprocess
import sys
from pathlib import Path
from typing import Dict, Optional, Any

_IS_WINDOWS = _platform_mod.system() == "Windows"

# This adapter ships as a Hermes plugin (``~/.hermes/plugins/decentchat/``).
# ``gateway.*`` and ``hermes_constants`` live in the hermes-agent package, which
# is already importable in the process that loads this plugin.  The RAG helper
# is bundled alongside this file, so import it plugin-locally with a sys.path
# fallback for out-of-package contexts (e.g. the standalone search tool).
_PLUGIN_DIR = Path(__file__).resolve().parent
if str(_PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_DIR))

from gateway.config import Platform, PlatformConfig
from gateway.platforms.base import (
    BasePlatformAdapter,
    MessageEvent,
    MessageType,
    SendResult,
    cache_image_from_url,
)
from decentchat_rag import get_rag as _get_decentchat_rag

logger = logging.getLogger(__name__)


def _kill_port_process(port: int) -> None:
    """Kill any process listening on the given TCP port."""
    try:
        if _IS_WINDOWS:
            result = subprocess.run(
                ["netstat", "-ano", "-p", "TCP"],
                capture_output=True, text=True, timeout=5,
            )
            for line in result.stdout.splitlines():
                parts = line.split()
                if len(parts) >= 5 and parts[3] == "LISTENING":
                    local_addr = parts[1]
                    if local_addr.endswith(f":{port}"):
                        try:
                            subprocess.run(
                                ["taskkill", "/PID", parts[4], "/F"],
                                capture_output=True, timeout=5,
                            )
                        except subprocess.SubprocessError:
                            pass
        else:
            result = subprocess.run(
                ["fuser", f"{port}/tcp"],
                capture_output=True, timeout=5,
            )
            if result.returncode == 0:
                subprocess.run(
                    ["fuser", "-k", f"{port}/tcp"],
                    capture_output=True, timeout=5,
                )
    except Exception:
        pass


def check_decentchat_requirements() -> bool:
    """Check if DecentChat dependencies are available (requires Node.js)."""
    try:
        result = subprocess.run(
            ["node", "--version"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return result.returncode == 0
    except Exception:
        return False


class DecentChatAdapter(BasePlatformAdapter):
    """
    DecentChat adapter.

    Uses an HTTP bridge pattern:
      1. A Node.js process runs the DecentChat P2P client.
      2. Messages are forwarded via HTTP long-polling to this Python adapter.
      3. Replies are sent back through the bridge HTTP API.

    Configuration (from PlatformConfig.extra):
      - seed_phrase      (required) Wallet seed phrase for DecentChat identity
      - bridge_port      (default: 3001) HTTP port for bridge communication
      - bridge_script    (default: bundled bridge.js path)
      - signaling_server (default: https://0.peerjs.com/)
      - alias            (default: Hermes Agent) Display name on the network
      - data_dir         (default: ~/.hermes/decentchat/data)
      - invites          List or comma-separated string of peer IDs to invite
      - stt_engine       Speech-to-text engine for the bridge
      - tts_engine       Text-to-speech engine for the bridge
      - tts_api_key      API key for TTS engine
      - tts_voice        Voice ID/name for TTS engine
    """

    MAX_MESSAGE_LENGTH = 65536

    _DEFAULT_BRIDGE_SCRIPT = (
        Path(__file__).resolve().parent
        / "bridge"
        / "bridge.js"
    )

    def __init__(self, config: PlatformConfig):
        super().__init__(config, Platform.DECENTCHAT)
        self._bridge_process: Optional[subprocess.Popen] = None
        self._bridge_port: int = int(config.extra.get("bridge_port", 3001))
        self._bridge_host: str = str(config.extra.get("bridge_host", "127.0.0.1")).strip() or "127.0.0.1"
        self._bridge_script: str = config.extra.get(
            "bridge_script", str(self._DEFAULT_BRIDGE_SCRIPT)
        )
        self._signaling_server: str = config.extra.get(
            "signaling_server", "https://0.peerjs.com/"
        )
        self._alias: str = config.extra.get("alias", "Hermes Agent")
        # Conversation window (minutes) — forwarded to the bridge so config.yaml
        # works without an env var. None = bridge default (10).
        self._conversation_window_minutes = config.extra.get("conversation_window_minutes")
        from hermes_constants import get_hermes_dir
        self._data_dir: Path = Path(
            config.extra.get(
                "data_dir",
                get_hermes_dir("platforms/decentchat/data", "decentchat/data"),
            )
        ).expanduser()
        # Invites: list or comma-separated string of peer IDs
        raw_invites = config.extra.get("invites", [])
        if isinstance(raw_invites, list):
            self._invites = [str(i).strip() for i in raw_invites if str(i).strip()]
        else:
            self._invites = [p.strip() for p in str(raw_invites).split(",") if p.strip()]
        # Voice / STT / TTS settings
        self._stt_engine: Optional[str] = config.extra.get("stt_engine")
        self._tts_engine: Optional[str] = config.extra.get("tts_engine")
        self._tts_api_key: Optional[str] = config.extra.get("tts_api_key")
        self._tts_voice: Optional[str] = config.extra.get("tts_voice")

        self._bridge_log: Optional[Path] = None
        self._bridge_log_fh = None
        self._poll_task: Optional[asyncio.Task] = None
        self._watchdog_task: Optional[asyncio.Task] = None
        # Remembered bridge spawn parameters so the watchdog can respawn the
        # subprocess without going through the full `connect()` lifecycle.
        self._bridge_cmd: Optional[list] = None
        self._bridge_cwd: Optional[str] = None
        self._http_session: Optional["aiohttp.ClientSession"] = None  # type: ignore[name-defined]
        self._session_lock_identity: Optional[str] = None
        # Per-chat typing state — refresh tasks keep the indicator alive past
        # the protocol TTL, and pending-stop tasks defer the off-state until
        # AFTER the response message is delivered (avoids visible "stopped
        # typing → long pause → message arrives" UX glitch).
        self._typing_refresh_tasks: Dict[str, asyncio.Task] = {}
        self._typing_pending_stops: Dict[str, asyncio.Task] = {}

    # ------------------------------------------------------------------
    # Connection lifecycle
    # ------------------------------------------------------------------

    async def connect(self) -> bool:
        """Start the DecentChat bridge and begin polling for messages."""
        if not check_decentchat_requirements():
            logger.warning("[%s] Node.js not found. DecentChat requires Node.js.", self.name)
            return False

        bridge_path = Path(self._bridge_script)
        if not bridge_path.exists():
            logger.warning("[%s] Bridge script not found: %s", self.name, bridge_path)
            return False

        logger.info("[%s] Bridge found at %s", self.name, bridge_path)

        # Acquire scoped lock to prevent duplicate sessions
        try:
            from gateway.status import acquire_scoped_lock

            self._session_lock_identity = str(self._data_dir)
            acquired, existing = acquire_scoped_lock(
                "decentchat-session",
                self._session_lock_identity,
                metadata={"platform": self.platform.value},
            )
            if not acquired:
                owner_pid = existing.get("pid") if isinstance(existing, dict) else None
                message = (
                    "Another local Hermes gateway is already using this DecentChat session"
                    + (f" (PID {owner_pid})." if owner_pid else ".")
                    + " Stop the other gateway before starting a second DecentChat bridge."
                )
                logger.error("[%s] %s", self.name, message)
                self._set_fatal_error("decentchat_session_lock", message, retryable=False)
                return False
        except Exception as e:
            logger.warning("[%s] Could not acquire session lock (non-fatal): %s", self.name, e)

        # Auto-install npm dependencies if node_modules doesn't exist
        bridge_dir = bridge_path.parent
        if not (bridge_dir / "node_modules").exists():
            print(f"[{self.name}] Installing DecentChat bridge dependencies...")
            try:
                install_result = subprocess.run(
                    ["npm", "install", "--silent"],
                    cwd=str(bridge_dir),
                    capture_output=True,
                    text=True,
                    timeout=120,
                )
                if install_result.returncode != 0:
                    print(f"[{self.name}] npm install failed: {install_result.stderr}")
                    return False
                print(f"[{self.name}] Dependencies installed")
            except Exception as e:
                print(f"[{self.name}] Failed to install dependencies: {e}")
                return False

        try:
            # Ensure data directory exists
            self._data_dir.mkdir(parents=True, exist_ok=True)

            # Check if bridge is already running and connected
            import aiohttp

            try:
                async with aiohttp.ClientSession() as session:
                    async with session.get(
                        f"http://127.0.0.1:{self._bridge_port}/health",
                        timeout=aiohttp.ClientTimeout(total=2),
                    ) as resp:
                        if resp.status == 200:
                            data = await resp.json()
                            bridge_status = data.get("status", "unknown")
                            if bridge_status == "connected":
                                print(
                                    f"[{self.name}] Using existing bridge "
                                    f"(status: {bridge_status})"
                                )
                                self._mark_connected()
                                self._bridge_process = None
                                self._http_session = aiohttp.ClientSession()
                                self._poll_task = asyncio.create_task(
                                    self._poll_messages()
                                )
                                self._watchdog_task = asyncio.create_task(self._bridge_watchdog())
                                return True
                            else:
                                print(
                                    f"[{self.name}] Bridge found but not connected "
                                    f"(status: {bridge_status}), restarting"
                                )
            except Exception:
                pass  # Bridge not running, start a new one

            # Kill any orphaned bridge from a previous gateway run
            _kill_port_process(self._bridge_port)
            await asyncio.sleep(1)

            # Build bridge subprocess args
            seed = self.config.extra.get("seed_phrase", "")
            cmd = [
                "node",
                str(bridge_path),
                "--port", str(self._bridge_port),
                "--data-dir", str(self._data_dir),
                "--seed-phrase", seed,
                "--alias", self._alias,
                "--signaling-server", self._signaling_server,
            ]
            if self._invites:
                cmd += ["--invites", ",".join(self._invites)]
            if self._conversation_window_minutes is not None:
                cmd += ["--conversation-window-minutes", str(self._conversation_window_minutes)]
            if self._stt_engine:
                cmd += ["--stt-engine", self._stt_engine]
            if self._tts_engine:
                cmd += ["--tts-engine", self._tts_engine]
            if self._tts_api_key:
                cmd += ["--tts-api-key", self._tts_api_key]
            if self._tts_voice:
                cmd += ["--tts-voice", self._tts_voice]

            # Remember spawn params so the watchdog can respawn this exact
            # subprocess later without re-running the full connect() lifecycle.
            self._bridge_cmd = list(cmd)
            self._bridge_cwd = str(bridge_dir)

            # Route bridge output to a log file
            self._bridge_log = self._data_dir.parent / "bridge.log"
            bridge_log_fh = open(self._bridge_log, "a")
            self._bridge_log_fh = bridge_log_fh

            self._bridge_process = subprocess.Popen(
                cmd,
                stdout=bridge_log_fh,
                stderr=bridge_log_fh,
                preexec_fn=None if _IS_WINDOWS else os.setsid,
                cwd=str(bridge_dir),
            )

            # Phase 1: wait for the HTTP server to come up (up to 15 s)
            http_ready = False
            data: Dict[str, Any] = {}
            for _ in range(15):
                await asyncio.sleep(1)
                if self._bridge_process.poll() is not None:
                    print(
                        f"[{self.name}] Bridge process died "
                        f"(exit code {self._bridge_process.returncode})"
                    )
                    print(f"[{self.name}] Check log: {self._bridge_log}")
                    self._close_bridge_log()
                    return False
                try:
                    async with aiohttp.ClientSession() as session:
                        async with session.get(
                            f"http://127.0.0.1:{self._bridge_port}/health",
                            timeout=aiohttp.ClientTimeout(total=2),
                        ) as resp:
                            if resp.status == 200:
                                http_ready = True
                                data = await resp.json()
                                if data.get("status") == "connected":
                                    print(f"[{self.name}] Bridge ready (status: connected)")
                                    break
                except Exception:
                    continue

            if not http_ready:
                print(f"[{self.name}] Bridge HTTP server did not start in 15s")
                print(f"[{self.name}] Check log: {self._bridge_log}")
                self._close_bridge_log()
                return False

            # Phase 2: wait for DecentChat connection (up to 15 s more)
            if data.get("status") != "connected":
                print(f"[{self.name}] Bridge HTTP ready, waiting for DecentChat connection...")
                for _ in range(15):
                    await asyncio.sleep(1)
                    if self._bridge_process.poll() is not None:
                        print(f"[{self.name}] Bridge process died during connection")
                        print(f"[{self.name}] Check log: {self._bridge_log}")
                        self._close_bridge_log()
                        return False
                    try:
                        async with aiohttp.ClientSession() as session:
                            async with session.get(
                                f"http://127.0.0.1:{self._bridge_port}/health",
                                timeout=aiohttp.ClientTimeout(total=2),
                            ) as resp:
                                if resp.status == 200:
                                    data = await resp.json()
                                    if data.get("status") == "connected":
                                        print(
                                            f"[{self.name}] Bridge ready (status: connected)"
                                        )
                                        break
                    except Exception:
                        continue
                else:
                    print(f"[{self.name}] ⚠ DecentChat not connected after 30s")
                    print(f"[{self.name}]   Bridge log: {self._bridge_log}")

            # Create a persistent HTTP session for all bridge communication
            self._http_session = aiohttp.ClientSession()

            # Start message polling task
            self._poll_task = asyncio.create_task(self._poll_messages())

            # Start bridge-health watchdog. Polls /health periodically and
            # respawns the bridge subprocess if it dies or if /health reports
            # `connected: false` for several consecutive checks.
            #
            # For external (un-managed) bridges, watchdog runs in probe-only
            # mode: it detects/report unhealthy bridge state but does not
            # attempt respawn.
            self._watchdog_task = asyncio.create_task(self._bridge_watchdog())

            # Kick off RAG index backfill in the background (non-blocking).
            # New messages from the poll loop get embedded incrementally; the
            # backfill catches up any pre-existing messages on first boot or
            # after a store wipe.
            try:
                asyncio.create_task(self._rag_backfill_startup())
            except Exception as e:
                logger.warning("[%s] RAG backfill task spawn failed: %s", self.name, e)

            self._mark_connected()
            print(f"[{self.name}] Bridge started on port {self._bridge_port}")
            return True

        except Exception as e:
            if self._session_lock_identity:
                try:
                    from gateway.status import release_scoped_lock
                    release_scoped_lock("decentchat-session", self._session_lock_identity)
                except Exception:
                    pass
            logger.error("[%s] Failed to start bridge: %s", self.name, e, exc_info=True)
            self._close_bridge_log()
            return False

    def _close_bridge_log(self) -> None:
        """Close the bridge log file handle if open."""
        if self._bridge_log_fh:
            try:
                self._bridge_log_fh.close()
            except Exception:
                pass
            self._bridge_log_fh = None

    async def _check_managed_bridge_exit(self) -> Optional[str]:
        """Return a fatal error message if the managed bridge child exited.

        If the bridge-health watchdog is active, this returns None — a dead
        subprocess is a transient recovery condition, not a fatal error, and
        the watchdog owns the respawn. The poll loop will see the next
        `/messages` HTTP call fail, sleep, and retry; once the watchdog's
        respawn completes the long-poll reconnects automatically.
        """
        if self._bridge_process is None:
            return None
        returncode = self._bridge_process.poll()
        if returncode is None:
            return None
        # Watchdog in charge → don't escalate, don't set fatal. Just log.
        if self._watchdog_task is not None and not self._watchdog_task.done():
            logger.warning(
                "[%s] Bridge process exited (code %s) — watchdog will respawn",
                self.name,
                returncode,
            )
            return None
        message = f"DecentChat bridge process exited unexpectedly (code {returncode})."
        if not self.has_fatal_error:
            logger.error("[%s] %s", self.name, message)
            self._set_fatal_error("decentchat_bridge_exited", message, retryable=True)
            self._close_bridge_log()
            await self._notify_fatal_error()
        return self.fatal_error_message or message

    # ------------------------------------------------------------------
    # Bridge health watchdog
    # ------------------------------------------------------------------
    #
    # The legacy connect() path only checks /health during startup. Once the
    # bridge was marked "connected" it was never re-checked, which meant a
    # zombied bridge (e.g. PeerJS signaling silently dead while the HTTP
    # server stayed up) could leave Xena permanently offline on DecentChat
    # without the gateway noticing.
    #
    # The watchdog closes that gap by:
    #   1. Polling /health every `WATCHDOG_POLL_INTERVAL` seconds.
    #   2. Counting consecutive failures (HTTP error, non-200, or
    #      `connected: false`). `connected` is now honest after the
    #      `decent-hermes` bridge-side fix: it mirrors the real
    #      PeerTransport signaling state.
    #   3. Also detecting a subprocess that exited outright.
    #   4. After `WATCHDOG_FAIL_THRESHOLD` consecutive failures, killing the
    #      subprocess and respawning it with the stashed cmd/cwd from
    #      connect(). The HTTP session and polling task remain live, so
    #      message flow resumes as soon as the new bridge comes up.
    #
    # The watchdog deliberately does NOT:
    #   - touch `_http_session` or `_poll_task` (they're bridge-agnostic)
    #   - mark the adapter as fatal-error (a transient respawn is recovery,
    #     not a fatal condition)
    #   - run when attached to an external bridge (self._bridge_process is
    #     None) — in that case we assume the operator supervises it.

    WATCHDOG_POLL_INTERVAL = 30          # baseline seconds between /health polls
    WATCHDOG_POLL_INTERVAL_MIN = 5       # unstable bridge → probe more frequently
    WATCHDOG_POLL_INTERVAL_MAX = 60      # healthy bridge → back off probe frequency
    WATCHDOG_POLL_RECOVERY_STEP = 5      # increase poll interval by this step on healthy checks
    WATCHDOG_FAIL_THRESHOLD = 3          # consecutive failures → respawn (busy event
                                         #   loop can drop 1-2 polls during sync storms;
                                         #   3 still recovers a hung bridge within ~2 min)
    WATCHDOG_HEALTH_TIMEOUT = 8          # seconds per /health request (bridge can block
                                         #   for a few seconds during sync import storms)
    WATCHDOG_STARTUP_GRACE = 5           # seconds to let a fresh bridge settle
    WATCHDOG_RESPAWN_READY_TIMEOUT = 30  # seconds to wait for a respawn to report healthy
    WATCHDOG_MAX_RESPAWNS = 5            # hard cap on consecutive respawn attempts

    # ---- Respawn backoff (anti-churn) -------------------------------------
    # Live forensics showed the watchdog SIGKILLing the bridge in tight ~5s
    # respawn loops: each restart triggers a heavy reconnect + re-sync, which
    # starves /health, which trips the watchdog again. To break that loop we
    # escalate the wait between respawns whenever the bridge dies *young* (i.e.
    # it never reached a stable uptime before failing again). A respawn that
    # survives WATCHDOG_HEALTHY_RESET_SECONDS resets the ladder to immediate.
    WATCHDOG_YOUNG_UPTIME_SECONDS = 60   # bridge dying within this window = "churning"
    WATCHDOG_HEALTHY_RESET_SECONDS = 600  # stable this long → reset backoff ladder
    # Backoff ladder applied to consecutive young deaths. First respawn is
    # immediate-ish (index 0); subsequent young deaths escalate and cap.
    WATCHDOG_RESPAWN_BACKOFF_LADDER = (0, 10, 30, 60, 120)

    def _watchdog_health_url(self) -> str:
        host = str(getattr(self, "_bridge_host", "127.0.0.1")).strip() or "127.0.0.1"
        return f"http://{host}:{self._bridge_port}/health"

    def _watchdog_target_is_local(self) -> bool:
        host = str(getattr(self, "_bridge_host", "127.0.0.1")).strip().lower()
        return host in {"127.0.0.1", "localhost", "::1", "0.0.0.0"}

    async def _bridge_watchdog(self) -> None:
        """Periodic bridge-health watchdog. Runs until disconnect()."""
        import aiohttp  # local import — keeps top-level imports lean
        import time as _time

        # Short grace period so the freshly-spawned bridge from connect()
        # isn't immediately probed on top of its own phase-2 waits.
        try:
            await asyncio.sleep(self.WATCHDOG_STARTUP_GRACE)
        except asyncio.CancelledError:
            return

        consecutive_failures = 0
        consecutive_respawns = 0
        # Index into WATCHDOG_RESPAWN_BACKOFF_LADDER. Advances each time the
        # bridge dies "young" (before reaching a stable uptime); resets to 0
        # once the bridge survives WATCHDOG_HEALTHY_RESET_SECONDS.
        backoff_index = 0
        # Wall-clock time the currently-supervised bridge was (re)started.
        # connect() spawned the live bridge; treat now as its start time.
        bridge_started_at = _time.monotonic()
        poll_interval = float(self.WATCHDOG_POLL_INTERVAL)
        health_url = self._watchdog_health_url()

        managed_bridge = (
            self._bridge_process is not None
            and self._bridge_cmd is not None
            and self._bridge_cwd is not None
        )
        probe_only_mode = (not managed_bridge) or (not self._watchdog_target_is_local())
        if probe_only_mode:
            logger.info(
                "[%s] Watchdog: probe-only mode active (target=%s, managed=%s)",
                self.name,
                health_url,
                managed_bridge,
            )

        async def _respawn_or_escalate(respawn_reason: str) -> None:
            nonlocal consecutive_respawns
            nonlocal backoff_index
            nonlocal bridge_started_at
            nonlocal poll_interval

            consecutive_respawns += 1
            if consecutive_respawns > self.WATCHDOG_MAX_RESPAWNS:
                max_attempts = self.WATCHDOG_MAX_RESPAWNS
                message = (
                    f"Watchdog reached max respawn limit ({max_attempts}) "
                    f"for bridge target {health_url}; last reason: {respawn_reason}"
                )
                logger.error("[%s] %s", self.name, message)
                try:
                    if getattr(self, "_fatal_error_message", None) is None:
                        self._set_fatal_error(
                            "decentchat_watchdog_max_respawns",
                            message,
                            retryable=False,
                        )
                except Exception:
                    pass
                try:
                    await self._notify_fatal_error()
                except Exception:
                    pass
                raise RuntimeError(message)

            # Uptime-aware backoff: a bridge that dies "young" (before reaching
            # a stable uptime) is churning, so escalate the wait. A bridge that
            # ran a good while before failing gets a fresh, immediate respawn.
            # The very first respawn stays immediate-ish (current behavior);
            # escalation kicks in only when the bridge keeps dying young.
            uptime = _time.monotonic() - bridge_started_at
            if uptime >= self.WATCHDOG_HEALTHY_RESET_SECONDS:
                # Bridge had been stable for a long time before dying — this is
                # an isolated failure, not churn. Reset the ladder and treat
                # this as the first respawn of a fresh sequence so isolated
                # failures spread over days can never accumulate into the
                # max-respawn circuit breaker.
                backoff_index = 0
                consecutive_respawns = 1
                logger.info(
                    "[%s] Watchdog: bridge ran %.0fs (>= %ds) before dying — "
                    "resetting respawn backoff ladder and respawn count",
                    self.name, uptime, self.WATCHDOG_HEALTHY_RESET_SECONDS,
                )
            elif uptime < self.WATCHDOG_YOUNG_UPTIME_SECONDS and consecutive_respawns > 1:
                # Died young AND this isn't the first respawn → escalate one rung
                # up the backoff ladder to break the respawn-churn loop.
                backoff_index = min(
                    backoff_index + 1,
                    len(self.WATCHDOG_RESPAWN_BACKOFF_LADDER) - 1,
                )
            # else: first respawn, or medium uptime (between young and reset
            # thresholds) — hold the current rung. The first respawn keeps the
            # immediate index-0 wait; medium uptime is neither clearly churning
            # nor clearly stable.

            backoff_seconds = self.WATCHDOG_RESPAWN_BACKOFF_LADDER[backoff_index]
            logger.warning(
                "[%s] Watchdog: respawn attempt %d/%d, backoff=%ds "
                "(prev uptime=%.0fs, young<%ds, ladder rung %d/%d) (reason: %s)",
                self.name,
                consecutive_respawns,
                self.WATCHDOG_MAX_RESPAWNS,
                backoff_seconds,
                uptime,
                self.WATCHDOG_YOUNG_UPTIME_SECONDS,
                backoff_index,
                len(self.WATCHDOG_RESPAWN_BACKOFF_LADDER) - 1,
                respawn_reason,
            )
            if backoff_seconds > 0:
                logger.info(
                    "[%s] Watchdog: delaying respawn by %ds to avoid respawn churn",
                    self.name, backoff_seconds,
                )
                await asyncio.sleep(backoff_seconds)

            try:
                await self._restart_bridge(reason=respawn_reason)
            except Exception as err:
                logger.exception("[%s] Watchdog: restart failed: %s", self.name, err)
            # Mark the new bridge's start time regardless of whether the respawn
            # fully succeeded, so the next death's uptime measurement is honest.
            bridge_started_at = _time.monotonic()
            poll_interval = float(self.WATCHDOG_POLL_INTERVAL_MIN)

        while True:
            try:
                await asyncio.sleep(poll_interval)
            except asyncio.CancelledError:
                return

            # Managed subprocess died outright — force immediate respawn.
            proc = self._bridge_process
            if proc is not None and proc.poll() is not None:
                exit_reason = f"process-exit code={proc.returncode}"
                if probe_only_mode:
                    logger.error(
                        "[%s] Watchdog: bridge process exited (%s) in probe-only mode; not respawning",
                        self.name,
                        exit_reason,
                    )
                else:
                    logger.warning(
                        "[%s] Watchdog: bridge process exited (code %s) — respawning",
                        self.name,
                        proc.returncode,
                    )
                    await _respawn_or_escalate(exit_reason)
                consecutive_failures = 0
                continue

            # Probe /health. connected=false OR HTTP failure counts as a hit.
            hit = False
            reason = ""
            try:
                async with aiohttp.ClientSession() as session:
                    async with session.get(
                        health_url,
                        timeout=aiohttp.ClientTimeout(total=self.WATCHDOG_HEALTH_TIMEOUT),
                    ) as resp:
                        if resp.status != 200:
                            hit = True
                            reason = f"HTTP {resp.status}"
                        else:
                            data = await resp.json()
                            if data.get("connected") is not True:
                                hit = True
                                reason = f"connected={data.get('connected')!r} status={data.get('status')!r}"
            except (aiohttp.ClientError, asyncio.TimeoutError, ValueError, OSError) as err:
                hit = True
                reason = f"probe error: {type(err).__name__}: {err}"
            except asyncio.CancelledError:
                return
            except Exception as err:
                # Unknown probe failure — don't crash the loop, just count it.
                hit = True
                reason = f"unexpected error: {type(err).__name__}: {err}"

            if hit:
                consecutive_failures += 1
                poll_interval = max(
                    float(self.WATCHDOG_POLL_INTERVAL_MIN),
                    poll_interval / 2.0,
                )
                logger.warning(
                    "[%s] Watchdog: /health unhealthy (%d/%d): %s (next poll in %.1fs)",
                    self.name,
                    consecutive_failures,
                    self.WATCHDOG_FAIL_THRESHOLD,
                    reason,
                    poll_interval,
                )
            else:
                if consecutive_failures > 0:
                    logger.info(
                        "[%s] Watchdog: /health recovered after %d failure(s)",
                        self.name,
                        consecutive_failures,
                    )
                consecutive_failures = 0
                # Reset the respawn accounting (backoff ladder AND the
                # max-respawn circuit breaker) only once the *current* bridge
                # has stayed healthy for WATCHDOG_HEALTHY_RESET_SECONDS. A
                # single healthy poll between deaths must NOT forgive churn —
                # that was exactly the bug that produced the 5s SIGKILL loops
                # (a respawned bridge is briefly healthy once during its heavy
                # reconnect/re-sync, which used to zero the counters).
                if backoff_index > 0 or consecutive_respawns > 0:
                    healthy_uptime = _time.monotonic() - bridge_started_at
                    if healthy_uptime >= self.WATCHDOG_HEALTHY_RESET_SECONDS:
                        logger.info(
                            "[%s] Watchdog: bridge healthy for %.0fs (>= %ds) — "
                            "resetting respawn backoff ladder and respawn count",
                            self.name, healthy_uptime,
                            self.WATCHDOG_HEALTHY_RESET_SECONDS,
                        )
                        backoff_index = 0
                        consecutive_respawns = 0
                poll_interval = min(
                    float(self.WATCHDOG_POLL_INTERVAL_MAX),
                    poll_interval + float(self.WATCHDOG_POLL_RECOVERY_STEP),
                )

            if consecutive_failures >= self.WATCHDOG_FAIL_THRESHOLD:
                if probe_only_mode:
                    logger.error(
                        "[%s] Watchdog: bridge unhealthy for %d consecutive checks in probe-only mode "
                        "(target=%s) — not respawning",
                        self.name,
                        consecutive_failures,
                        health_url,
                    )
                    consecutive_failures = 0
                    continue
                logger.error(
                    "[%s] Watchdog: bridge unhealthy for %d consecutive checks — respawning",
                    self.name,
                    consecutive_failures,
                )
                await _respawn_or_escalate(f"health-fail: {reason}")
                consecutive_failures = 0

    async def _restart_bridge(self, reason: str) -> None:
        """Kill the current bridge subprocess and respawn it using the
        remembered `_bridge_cmd`/`_bridge_cwd`. Called only by the watchdog.
        """
        import aiohttp

        if self._bridge_cmd is None or self._bridge_cwd is None:
            logger.warning(
                "[%s] Watchdog: cannot restart — no stashed spawn params (external bridge?)",
                self.name,
            )
            return

        logger.info("[%s] Watchdog: restarting bridge (reason: %s)", self.name, reason)

        # Kill the old process group (same logic as disconnect()).
        if self._bridge_process is not None:
            try:
                import signal as _signal
                try:
                    if _IS_WINDOWS:
                        self._bridge_process.terminate()
                    else:
                        os.killpg(os.getpgid(self._bridge_process.pid), _signal.SIGTERM)
                except (ProcessLookupError, PermissionError):
                    try:
                        self._bridge_process.terminate()
                    except Exception:
                        pass
                # Wait briefly for clean shutdown; SIGKILL if it lingers.
                for _ in range(10):
                    if self._bridge_process.poll() is not None:
                        break
                    await asyncio.sleep(0.2)
                if self._bridge_process.poll() is None:
                    try:
                        if _IS_WINDOWS:
                            self._bridge_process.kill()
                        else:
                            os.killpg(os.getpgid(self._bridge_process.pid), _signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        try:
                            self._bridge_process.kill()
                        except Exception:
                            pass
            except Exception as err:
                logger.warning("[%s] Watchdog: error killing old bridge: %s", self.name, err)

        # Evict anything still holding the port (safety net).
        try:
            _kill_port_process(self._bridge_port)
        except Exception:
            pass
        await asyncio.sleep(1)

        # Reuse the same log file; keep the existing handle open and let the
        # new subprocess append to it so the log stays continuous.
        if self._bridge_log_fh is None and self._bridge_log is not None:
            try:
                self._bridge_log_fh = open(self._bridge_log, "a")
            except Exception as err:
                logger.warning("[%s] Watchdog: could not reopen bridge log: %s", self.name, err)

        try:
            self._bridge_process = subprocess.Popen(
                list(self._bridge_cmd),
                stdout=self._bridge_log_fh,
                stderr=self._bridge_log_fh,
                preexec_fn=None if _IS_WINDOWS else os.setsid,
                cwd=self._bridge_cwd,
            )
        except Exception as err:
            logger.exception("[%s] Watchdog: failed to respawn bridge: %s", self.name, err)
            return

        # Wait for the new bridge to report healthy, up to RESPAWN_READY_TIMEOUT.
        health_url = f"http://127.0.0.1:{self._bridge_port}/health"
        for _ in range(self.WATCHDOG_RESPAWN_READY_TIMEOUT):
            await asyncio.sleep(1)
            if self._bridge_process.poll() is not None:
                logger.error(
                    "[%s] Watchdog: respawned bridge died during startup (code %s)",
                    self.name,
                    self._bridge_process.returncode,
                )
                return
            try:
                async with aiohttp.ClientSession() as session:
                    async with session.get(
                        health_url,
                        timeout=aiohttp.ClientTimeout(total=self.WATCHDOG_HEALTH_TIMEOUT),
                    ) as resp:
                        if resp.status == 200:
                            data = await resp.json()
                            if data.get("connected") is True:
                                logger.info(
                                    "[%s] Watchdog: respawned bridge healthy (PID %s)",
                                    self.name,
                                    self._bridge_process.pid,
                                )
                                return
            except Exception:
                continue

        logger.warning(
            "[%s] Watchdog: respawned bridge did not report healthy within %ds — "
            "will retry on next poll cycle",
            self.name,
            self.WATCHDOG_RESPAWN_READY_TIMEOUT,
        )

    async def disconnect(self) -> None:
        """Stop the DecentChat bridge and clean up."""
        # Cancel the watchdog BEFORE killing the bridge so it doesn't race
        # with us by trying to respawn what we're tearing down.
        if self._watchdog_task and not self._watchdog_task.done():
            self._watchdog_task.cancel()
            try:
                await self._watchdog_task
            except (asyncio.CancelledError, Exception):
                pass
        self._watchdog_task = None

        # Cancel any in-flight typing tasks so they don't keep poking the bridge
        for task in list(self._typing_refresh_tasks.values()):
            if not task.done():
                task.cancel()
        for task in list(self._typing_pending_stops.values()):
            if not task.done():
                task.cancel()
        self._typing_refresh_tasks.clear()
        self._typing_pending_stops.clear()

        if self._bridge_process:
            try:
                import signal as _signal
                try:
                    if _IS_WINDOWS:
                        self._bridge_process.terminate()
                    else:
                        os.killpg(
                            os.getpgid(self._bridge_process.pid), _signal.SIGTERM
                        )
                except (ProcessLookupError, PermissionError):
                    self._bridge_process.terminate()
                await asyncio.sleep(1)
                if self._bridge_process.poll() is None:
                    try:
                        if _IS_WINDOWS:
                            self._bridge_process.kill()
                        else:
                            os.killpg(
                                os.getpgid(self._bridge_process.pid), _signal.SIGKILL
                            )
                    except (ProcessLookupError, PermissionError):
                        self._bridge_process.kill()
            except Exception as e:
                print(f"[{self.name}] Error stopping bridge: {e}")
        else:
            print(f"[{self.name}] Disconnecting (external bridge left running)")

        if self._poll_task and not self._poll_task.done():
            self._poll_task.cancel()
            try:
                await self._poll_task
            except (asyncio.CancelledError, Exception):
                pass
        self._poll_task = None

        if self._http_session and not self._http_session.closed:
            await self._http_session.close()
        self._http_session = None

        if self._session_lock_identity:
            try:
                from gateway.status import release_scoped_lock
                release_scoped_lock("decentchat-session", self._session_lock_identity)
            except Exception as e:
                logger.warning(
                    "[%s] Error releasing DecentChat session lock: %s", self.name, e
                )

        self._mark_disconnected()
        self._bridge_process = None
        self._close_bridge_log()
        self._session_lock_identity = None
        print(f"[{self.name}] Disconnected")

    # ------------------------------------------------------------------
    # Message polling
    # ------------------------------------------------------------------

    async def _rag_backfill_startup(self) -> None:
        """Run a one-time RAG backfill of existing DecentChat messages on
        adapter startup. Runs after a small delay so the bridge has time to
        finish loading workspaces from disk.
        """
        try:
            await asyncio.sleep(2.0)
            rag = _get_decentchat_rag()
            stats = await rag.backfill()
            logger.info(
                "[%s] RAG backfill: scanned=%d embedded=%d skipped=%d (total in index: %d)",
                self.name, stats.get("scanned", 0), stats.get("embedded", 0),
                stats.get("skipped", 0), rag.count,
            )
        except Exception as e:
            logger.warning("[%s] RAG backfill failed: %s", self.name, e)

    async def _rag_index_self_reply(
        self, chat_id: str, content: str, message_id: Optional[str]
    ) -> None:
        """Embed Xena's own outgoing reply into the RAG index."""
        try:
            text = (content or "").strip()
            if not text:
                return
            # Parse chat_id "workspaceId:channelId" or "dm:peerId"
            if chat_id.startswith("dm:"):
                workspace_id = "direct"
                channel_id = chat_id[3:]
            elif ":" in chat_id:
                workspace_id, channel_id = chat_id.split(":", 1)
            else:
                workspace_id = ""
                channel_id = chat_id
            rag = _get_decentchat_rag()
            await rag.add_message(
                message_id=str(message_id or ""),
                channel_id=channel_id,
                workspace_id=workspace_id,
                sender_id="self",  # placeholder — we're Xena
                sender_name=self._alias or "Xena",
                timestamp=int(__import__("time").time() * 1000),
                content=text,
            )
        except Exception as e:
            logger.debug("[%s] RAG self-reply index failed: %s", self.name, e)

    async def _rag_index_event(self, event: MessageEvent, raw: Dict[str, Any]) -> None:
        """Embed an inbound message into the RAG index. Best-effort, never
        raises (failures are logged but the agent flow continues).
        """
        try:
            text = (event.text or "").strip()
            if not text:
                return
            rag = _get_decentchat_rag()
            await rag.add_message(
                message_id=str(raw.get("id") or event.message_id or ""),
                channel_id=str(raw.get("chatId") or event.source.chat_id or "").split(":", 1)[-1],
                workspace_id=str(raw.get("workspaceId") or "").strip()
                            or str(raw.get("chatId") or "").split(":", 1)[0]
                            if (raw.get("chatId") or "").count(":") >= 1 else "",
                sender_id=str(raw.get("senderId") or event.source.user_id or ""),
                sender_name=str(raw.get("senderAlias") or event.source.user_name or ""),
                timestamp=int(raw.get("timestamp") or 0),
                content=text,
            )
        except Exception as e:
            logger.debug("[%s] RAG incremental index failed: %s", self.name, e)

    async def _poll_messages(self) -> None:
        """Long-poll the bridge for incoming messages."""
        import aiohttp

        while self._running:
            if not self._http_session:
                break
            bridge_exit = await self._check_managed_bridge_exit()
            if bridge_exit:
                print(f"[{self.name}] {bridge_exit}")
                break
            try:
                async with self._http_session.get(
                    f"http://127.0.0.1:{self._bridge_port}/messages",
                    timeout=aiohttp.ClientTimeout(total=25),
                ) as resp:
                    if resp.status == 200:
                        messages = await resp.json()
                        for msg_data in messages:
                            event = self._build_message_event(msg_data)
                            if event:
                                # Index in RAG (best-effort, fire-and-forget)
                                asyncio.create_task(self._rag_index_event(event, msg_data))
                                await self.handle_message(event)
            except asyncio.CancelledError:
                break
            except Exception as e:
                bridge_exit = await self._check_managed_bridge_exit()
                if bridge_exit:
                    print(f"[{self.name}] {bridge_exit}")
                    break
                logger.debug("[%s] Poll error: %s", self.name, e)
                await asyncio.sleep(5)

    def _build_message_event(self, data: Dict[str, Any]) -> Optional[MessageEvent]:
        """Build a MessageEvent from bridge message data."""
        try:
            sender_id = str(data.get("senderId") or "")
            sender_alias = str(data.get("senderAlias") or "")
            body = str(data.get("body") or "")
            chat_id = str(data.get("chatId") or "")
            thread_id = data.get("threadId")
            is_group = bool(data.get("isGroup", True))
            msg_type = MessageType.TEXT
            chat_type = "group" if is_group else "dm"
            # Skip only messages where alias exactly matches our own alias (self-messages)
            if sender_alias and self._alias and sender_alias.lower() == self._alias.lower():
                return None
            source = self.build_source(
                chat_id=chat_id,
                chat_name=data.get("chatName"),
                chat_type=chat_type,
                user_id=sender_id,
                user_name=sender_alias,
                # Forwarding threadId here causes Hermes' build_session_key
                # to create a separate session per thread, so multiple parallel
                # conversations from the same user in the same channel don't
                # block each other.
                thread_id=str(thread_id) if thread_id else None,
            )
            return MessageEvent(
                text=body,
                message_type=msg_type,
                source=source,
                raw_message=data,
                message_id=data.get("id"),
            )
        except Exception as e:
            logger.debug("[%s] Error building event: %s", self.name, e)
            return None

    # ------------------------------------------------------------------
    # Sending
    # ------------------------------------------------------------------

    async def send(
        self,
        chat_id: str,
        content: str,
        reply_to: Optional[str] = None,
        metadata: Optional[Dict[str, Any]] = None,
    ) -> SendResult:
        """Send a text message via the DecentChat bridge."""
        if not self._running or not self._http_session:
            return SendResult(success=False, error="Not connected")
        bridge_exit = await self._check_managed_bridge_exit()
        if bridge_exit:
            return SendResult(success=False, error=bridge_exit)

        try:
            import aiohttp

            payload: Dict[str, Any] = {"chatId": chat_id, "body": content}
            if reply_to:
                payload["replyTo"] = reply_to
            # Attach current model meta so DecentChat clients can show which model replied
            model_meta = self._build_model_meta()
            if model_meta:
                payload["model"] = model_meta
            async with self._http_session.post(
                f"http://127.0.0.1:{self._bridge_port}/send",
                json=payload,
                timeout=aiohttp.ClientTimeout(total=30),
            ) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    # Now that the response message has been delivered to peers,
                    # immediately turn off the typing indicator. This preempts the
                    # deferred stop scheduled by the gateway's stop_typing() call
                    # and eliminates the visible "stopped typing → wait → message
                    # arrives" gap the user reported.
                    try:
                        await self._force_stop_typing(chat_id)
                    except Exception:
                        pass
                    # Also index Xena's own reply in the RAG store so semantic
                    # search covers both sides of the conversation.  Fire-and-
                    # forget; failures are already logged inside _rag_index_self.
                    try:
                        asyncio.create_task(
                            self._rag_index_self_reply(chat_id, content, data.get("messageId"))
                        )
                    except Exception:
                        pass
                    return SendResult(
                        success=True,
                        message_id=data.get("messageId"),
                        raw_response=data,
                    )
                error = await resp.text()
                return SendResult(success=False, error=error)
        except Exception as e:
            # Last-resort error fallback: try to surface the failure to the user
            # so they don't see silent dead air. Best-effort only.
            try:
                await self._send_error_fallback(chat_id, reply_to, str(e))
            except Exception:
                pass
            return SendResult(success=False, error=str(e))

    def _build_model_meta(self) -> Optional[Dict[str, Any]]:
        """Build model metadata for the currently active gateway model."""
        try:
            from gateway.run import _resolve_gateway_model
            model_id = _resolve_gateway_model()
            if not model_id:
                return None
            return {
                "modelId": model_id,
                "modelName": model_id,
                "modelLabel": model_id,
            }
        except Exception:
            return None

    async def _send_error_fallback(self, chat_id: str, reply_to: Optional[str], reason: str) -> None:
        """Best-effort fallback notice when normal send fails."""
        if not self._http_session:
            return
        try:
            import aiohttp
            payload = {
                "chatId": chat_id,
                "body": "⚠️ Sorry — I ran into an internal error generating a reply. Please try again.",
            }
            if reply_to:
                payload["replyTo"] = reply_to
            async with self._http_session.post(
                f"http://127.0.0.1:{self._bridge_port}/send",
                json=payload,
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status != 200:
                    logger.warning("[%s] Error fallback send failed (status=%s, reason=%s)", self.name, resp.status, reason)
        except Exception as e:
            logger.warning("[%s] Error fallback send raised: %s (original=%s)", self.name, e, reason)

    async def send_typing(self, chat_id: str, metadata=None) -> None:
        """
        Start a continuously-refreshed typing indicator for the chat.

        DecentChat typing indicators expire after a few seconds of silence, so we
        spin up a background task that re-pings every 4s until stop_typing() is
        called or send() completes.
        """
        # Cancel any pending stop — we're typing again
        pending = self._typing_pending_stops.pop(chat_id, None)
        if pending and not pending.done():
            pending.cancel()
        # Cancel and replace any existing refresh loop
        existing = self._typing_refresh_tasks.get(chat_id)
        if existing and not existing.done():
            existing.cancel()
        self._typing_refresh_tasks[chat_id] = asyncio.create_task(
            self._typing_refresh_loop(chat_id)
        )

    async def _typing_refresh_loop(self, chat_id: str) -> None:
        """Keep the typing indicator alive by re-pinging every 4 seconds."""
        try:
            while self._running:
                await self._send_typing_state(chat_id, True)
                await asyncio.sleep(4)
        except asyncio.CancelledError:
            pass
        except Exception as e:
            logger.debug("[%s] typing refresh loop error: %s", self.name, e)

    async def stop_typing(self, chat_id: str) -> None:
        """
        Schedule typing to stop, but DEFER the actual off-signal so it lands
        after the response message is delivered. The gateway calls stop_typing
        BEFORE send(), which would otherwise create a visible gap where the user
        sees "typing stopped → wait → message arrives". Instead we cancel the
        refresh loop now and arm a delayed stop that send() can preempt.
        """
        # Stop the refresh loop immediately so we don't keep advertising "typing"
        refresh = self._typing_refresh_tasks.pop(chat_id, None)
        if refresh and not refresh.done():
            refresh.cancel()
        # Cancel any prior pending stop
        prior = self._typing_pending_stops.pop(chat_id, None)
        if prior and not prior.done():
            prior.cancel()
        # Arm a deferred stop — send() will preempt it on success
        self._typing_pending_stops[chat_id] = asyncio.create_task(
            self._deferred_typing_stop(chat_id)
        )

    async def _deferred_typing_stop(self, chat_id: str) -> None:
        """Wait briefly, then actually send typing=false (safety net if no send happens)."""
        try:
            await asyncio.sleep(5)  # Generous window for send() to land
            await self._send_typing_state(chat_id, False)
        except asyncio.CancelledError:
            pass
        finally:
            self._typing_pending_stops.pop(chat_id, None)

    async def _send_typing_state(self, chat_id: str, typing: bool) -> None:
        if not self._running or not self._http_session:
            return
        try:
            import aiohttp
            async with self._http_session.post(
                f"http://127.0.0.1:{self._bridge_port}/typing",
                json={"chatId": chat_id, "typing": typing},
                timeout=aiohttp.ClientTimeout(total=5),
            ) as resp:
                if resp.status != 200:
                    logger.debug("[%s] typing %s failed: status=%s", self.name, typing, resp.status)
        except Exception as e:
            logger.debug("[%s] typing %s raised: %s", self.name, typing, e)

    async def _force_stop_typing(self, chat_id: str) -> None:
        """Cancel everything and immediately send typing=false. Called from send()."""
        refresh = self._typing_refresh_tasks.pop(chat_id, None)
        if refresh and not refresh.done():
            refresh.cancel()
        pending = self._typing_pending_stops.pop(chat_id, None)
        if pending and not pending.done():
            pending.cancel()
        await self._send_typing_state(chat_id, False)

    async def send_image(
        self,
        chat_id: str,
        image_url: str,
        caption: Optional[str] = None,
        reply_to: Optional[str] = None,
    ) -> SendResult:
        """Send an image caption as text (v1 text fallback)."""
        text = caption or image_url
        return await self.send(chat_id, text)

    async def get_chat_info(self, chat_id: str) -> Dict[str, Any]:
        """Get information about a DecentChat chat."""
        if not self._running or not self._http_session:
            return {"name": chat_id, "type": "dm", "chat_id": chat_id}
        if await self._check_managed_bridge_exit():
            return {"name": chat_id, "type": "dm", "chat_id": chat_id}

        try:
            import aiohttp

            encoded_id = chat_id.replace(":", "~")
            async with self._http_session.get(
                f"http://127.0.0.1:{self._bridge_port}/chat/{encoded_id}",
                timeout=aiohttp.ClientTimeout(total=10),
            ) as resp:
                if resp.status == 200:
                    data = await resp.json()
                    return {
                        "name": data.get("name", chat_id),
                        "type": "group" if data.get("isGroup") else "dm",
                        "chat_id": chat_id,
                    }
        except Exception as e:
            logger.debug("Could not get DecentChat chat info for %s: %s", chat_id, e)

        return {"name": chat_id, "type": "dm", "chat_id": chat_id}
