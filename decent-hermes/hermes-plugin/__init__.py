"""DecentChat platform plugin for Hermes Agent.

Registers the DecentChat P2P gateway adapter and its semantic-search tool
entirely through the plugin system — zero changes to core Hermes code.
This replaces the old ``decent-hermes-patch`` (a 19-file ``git apply`` patch
+ launchd watcher) that broke on every upstream drift.

What ``register(ctx)`` wires up, declaratively:
  - the gateway adapter (DecentChatAdapter) via the platform registry
  - config.yaml -> PlatformConfig.extra plumbing (apply_yaml_config_fn) so
    top-level keys like ``seed_phrase`` reach the adapter
  - env-driven auto-enable (env_enablement_fn)
  - user allowlist (allowed_users_env / allow_all_env)
  - cron / notification delivery (cron_deliver_env_var)
  - system-prompt hint (platform_hint)
  - the decentchat_search tool

Send routing needs no custom code: tools/send_message_tool._send_via_adapter
looks the live adapter up in the registry and calls adapter.send().
"""

import os
import sys
from pathlib import Path

_PLUGIN_DIR = Path(__file__).resolve().parent
if str(_PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(_PLUGIN_DIR))


# ---------------------------------------------------------------------------
# DecentChat-specific helpers
# ---------------------------------------------------------------------------

def _check_requirements() -> bool:
    """True when the adapter's dependencies (Node.js) are available."""
    try:
        from adapter import check_decentchat_requirements
        return bool(check_decentchat_requirements())
    except Exception:
        return False


def _validate_config(config) -> bool:
    """A DecentChat platform is usable once it has a seed phrase.

    The seed phrase may arrive via DECENTCHAT_SEED_PHRASE or via the
    config.yaml ``seed_phrase`` key (which apply_yaml_config_fn lands in
    ``config.extra``).
    """
    extra = getattr(config, "extra", {}) or {}
    return bool(os.getenv("DECENTCHAT_SEED_PHRASE") or extra.get("seed_phrase"))


def _is_connected(config) -> bool:
    """Enabled + has a seed phrase => considered connectable.

    Mirrors the WhatsApp model: the bridge handles the actual auth, so we
    only gate on the identity being present.
    """
    return _validate_config(config)


# Keys this platform understands as bare top-level YAML keys under
# ``platforms.decentchat:``.  Anything here is mirrored into
# PlatformConfig.extra so DecentChatAdapter (which reads config.extra.*)
# sees them whether the user wrote them top-level or nested under extra:.
_YAML_KEYS = (
    "seed_phrase", "alias", "invites", "signaling_server",
    "bridge_port", "bridge_host", "bridge_script", "data_dir",
    "stt_engine", "tts_engine", "tts_api_key", "tts_voice",
)

# Mapping of optional env vars -> the extra key they seed.
_ENV_TO_EXTRA = {
    "DECENTCHAT_SEED_PHRASE": "seed_phrase",
    "DECENTCHAT_ALIAS": "alias",
    "DECENTCHAT_SIGNALING_SERVER": "signaling_server",
    "DECENTCHAT_BRIDGE_PORT": "bridge_port",
    "DECENTCHAT_DATA_DIR": "data_dir",
}


def _apply_yaml_config(yaml_cfg: dict, platform_cfg: dict):
    """Translate ``platforms.decentchat:`` YAML keys into PlatformConfig.extra.

    Called by load_gateway_config() after the generic shared-key loop and
    before _apply_env_overrides().  Returns a dict merged into
    PlatformConfig.extra.  This is the plugin-owned replacement for the core
    ``from_dict`` ``_known``/extra-merge hunk in the old patch — it keeps
    config.py free of DecentChat-specific knowledge.

    The hook receives the platform's own config block as ``platform_cfg``
    (keys: enabled, seed_phrase, alias, invites, ...).  ``yaml_cfg`` is the
    whole top-level config and is generally NOT where these keys live, so we
    read from ``platform_cfg``.
    """
    seeded = {}
    src = platform_cfg or {}
    # Bare top-level keys take effect unless an explicit extra: block already
    # set them (extra: wins — it is merged by core after this returns).
    existing_extra = src.get("extra", {}) or {}
    for key in _YAML_KEYS:
        if key in src and key not in existing_extra:
            seeded[key] = src[key]
    return seeded or None


def _env_enablement():
    """Seed PlatformConfig.extra (and enable) from env vars when no YAML.

    Returns a dict of extra fields, or None to skip.  Lets env-only setups
    show up in `hermes gateway status` before the adapter is constructed.
    """
    if not os.getenv("DECENTCHAT_SEED_PHRASE"):
        return None
    extra = {}
    for env_name, extra_key in _ENV_TO_EXTRA.items():
        val = os.getenv(env_name)
        if val:
            extra[extra_key] = val
    invites = os.getenv("DECENTCHAT_INVITES")
    if invites:
        extra["invites"] = [p.strip() for p in invites.split(",") if p.strip()]
    return extra or None


# ---------------------------------------------------------------------------
# Plugin entry point
# ---------------------------------------------------------------------------

def register(ctx) -> None:
    """Plugin entry point: called once by the Hermes plugin loader."""
    from adapter import DecentChatAdapter

    ctx.register_platform(
        name="decentchat",
        label="DecentChat",
        adapter_factory=lambda cfg: DecentChatAdapter(cfg),
        check_fn=_check_requirements,
        validate_config=_validate_config,
        is_connected=_is_connected,
        required_env=["DECENTCHAT_SEED_PHRASE"],
        install_hint="Install Node.js >= 18 (https://nodejs.org)",
        # config.yaml -> extra plumbing (the seed-phrase fix, owned here).
        apply_yaml_config_fn=_apply_yaml_config,
        # env-only auto-enable.
        env_enablement_fn=_env_enablement,
        # cron / notification delivery target.
        cron_deliver_env_var="DECENTCHAT_HOME_CHANNEL",
        # user authorization.
        allowed_users_env="DECENTCHAT_ALLOWED_USERS",
        allow_all_env="DECENTCHAT_ALLOW_ALL_USERS",
        # DecentChat messages are plain text; bridge accepts large bodies.
        max_message_length=65536,
        # privacy: peer IDs are not phone numbers.
        pii_safe=False,
        emoji="🕸️",
        platform_hint=(
            "You are on DecentChat, a P2P end-to-end encrypted chat network. "
            "Messages do not support markdown rendering — use plain text only. "
            "The network is decentralised; there are no central servers. "
            "Chat IDs are in the format workspaceId:channelId (groups) or "
            "dm:peerId (direct)."
        ),
    )

    # Semantic-search tool over the local DecentChat RAG index.
    try:
        from search_tool import register_search_tool
        register_search_tool(ctx)
    except Exception as e:  # pragma: no cover - defensive
        import logging
        logging.getLogger(__name__).warning(
            "DecentChat plugin: failed to register decentchat_search tool: %s", e
        )


__all__ = ["register"]
