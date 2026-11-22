"""Command line: ``python -m feura serve`` and ``python -m feura doctor``."""

from __future__ import annotations

import argparse
import asyncio
import logging
import secrets
import sqlite3
import sys
import webbrowser
from pathlib import Path

from . import __version__
from .config import default_home, load_config, load_secrets_env


def _load(args):
    home = Path(args.home).expanduser().resolve() if args.home else default_home()
    secrets_loaded = load_secrets_env(home) if home.exists() else []
    overrides: dict = {}
    if getattr(args, "workspace", None):
        overrides["workspace"] = {"path": str(Path(args.workspace).expanduser().resolve())}
    if getattr(args, "port", None):
        overrides.setdefault("server", {})["port"] = args.port
    if getattr(args, "provider", None):
        overrides["active_provider"] = args.provider
    config = load_config(home, overrides)
    return home, config, secrets_loaded


def cmd_serve(args) -> int:
    import uvicorn

    from .agent import Harness
    from .server import create_app

    home, config, secret_list = _load(args)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s",
                        handlers=[logging.FileHandler(home / "feura.log", encoding="utf-8")])
    if config.server.host not in ("127.0.0.1", "localhost", "::1") and not args.allow_remote:
        print("Refusing to listen on a non-loopback address: feura has no multi-user security.\n"
              "Use --allow-remote only on a network you fully trust.", file=sys.stderr)
        return 2
    harness = Harness(config, home)
    for value in secret_list:
        harness.redactor.add_secret(value)
    token = secrets.token_urlsafe(24)
    app = create_app(harness, token=token)
    url = f"http://127.0.0.1:{config.server.port}/?k={token}"
    usable, reason = config.provider_state(harness.active_provider)
    print(f"feura {__version__}")
    print(f"  data folder : {home}")
    print(f"  workspace   : {harness.workspace}")
    print(f"  model       : {harness.active_provider} / {config.providers[harness.active_provider].model}"
          + ("" if usable else f"  [NOT READY: {reason}]"))
    print(f"  sandbox     : {harness.sandbox.name}  (network isolated: {harness.sandbox.network_isolated}, "
          f"filesystem isolated: {harness.sandbox.filesystem_isolated})")
    if harness.interrupted:
        print(f"  note        : {harness.interrupted} request(s) were interrupted by the previous shutdown")
    print(f"\nOpen this link in your browser (it contains this session's key):\n  {url}\n\nPress Ctrl+C to stop.")
    if config.server.open_browser and not args.no_browser:
        try:
            webbrowser.open(url)
        except Exception:  # noqa: BLE001
            pass
    uvicorn.run(app, host=config.server.host, port=config.server.port, log_level="warning", access_log=False)
    return 0


async def _doctor(args) -> int:
    from .agent import Harness
    from .providers import ProviderError
    from .types import Message

    home, config, _ = _load(args)
    failures = 0

    def line(ok, label: str, detail: str = "") -> None:
        nonlocal failures
        mark = {True: "[ ok ]", False: "[FAIL]", None: "[warn]"}[ok]
        if ok is False:
            failures += 1
        print(f"{mark} {label}" + (f": {detail}" if detail else ""))

    print(f"feura {__version__} doctor\n")
    line(sys.version_info >= (3, 11), "Python", sys.version.split()[0] + " (3.11 or newer required)")
    line(True, "Data folder", str(home))
    try:
        sqlite3.connect(":memory:").execute("CREATE VIRTUAL TABLE t USING fts5(x)")
        line(True, "SQLite full-text search (FTS5)", sqlite3.sqlite_version)
    except sqlite3.OperationalError:
        line(None, "SQLite FTS5 missing", "keyword search will use a slower scan")
    harness = Harness(config, home)
    line(True, "Workspace", str(harness.workspace))

    name = harness.active_provider
    cfg = config.providers[name]
    usable, reason = config.provider_state(name)
    provider = None
    if not usable:
        line(False, f"Model provider '{name}'", reason)
    else:
        try:
            provider = harness.provider()
            health = await provider.health()
            line(bool(health.get("ok")), f"Model provider '{name}' ({cfg.model})", str(health.get("detail", "")))
            facts = health.get("model_facts") or {}
            if facts:
                print(f"         reported by the runtime: {facts.get('parameter_size') or '?'} parameters, "
                      f"quantization {facts.get('quantization') or '?'}, license: {facts.get('license') or 'not reported'}")
            caps = health.get("capabilities")
            if caps is not None:
                line("tools" in caps, "Model advertises tool calling", ", ".join(caps))
            if not health.get("ok"):
                provider = None
        except ProviderError as exc:
            line(False, f"Model provider '{name}'", str(exc))
            provider = None

    if provider is not None and not args.skip_model:
        print("       ... asking the model for one tool call (may take a while on first load)")
        tool = {"name": "get_time", "description": "Get the current time for a city.",
                "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"],
                               "additionalProperties": False}}
        calls, text = [], ""
        try:
            async for ev in provider.stream_chat(system="You are a helpful assistant. Use tools when they help.",
                                                 messages=[Message(role="user", content="What time is it in Paris? Use the tool.")],
                                                 tools=[tool], max_tokens=512):
                if ev.type == "tool_call" and ev.call:
                    calls.append(ev.call)
                elif ev.type == "text":
                    text += ev.text
            good = bool(calls) and calls[0].name == "get_time" and isinstance(calls[0].arguments, dict)
            line(good, "Live tool-call round trip", f"{calls[0].name}({calls[0].arguments})" if calls
                 else f"model answered in text instead: {text[:120]!r}")
        except ProviderError as exc:
            line(False, "Live tool-call round trip", str(exc))

    if config.embeddings.enabled:
        embedder = harness.embedder()
        if embedder is None:
            line(None, "Embeddings", "provider unavailable; retrieval will use keyword search only")
        else:
            try:
                vectors = await embedder.embed(["hello world"])
                line(True, f"Embeddings ({config.embeddings.model})", f"{len(vectors[0])} dimensions")
            except Exception as exc:  # noqa: BLE001
                line(None, f"Embeddings ({config.embeddings.model})",
                     f"not available ({exc}); retrieval will use keyword search only")
    else:
        line(None, "Embeddings", "disabled in config; retrieval uses keyword search only")

    sandbox = harness.sandbox
    result = await sandbox.run("echo feura-sandbox-ok", harness.workspace, 30)
    line(result.exit_code == 0 and "feura-sandbox-ok" in result.output, f"Sandbox '{sandbox.name}' runs a command",
         result.error or result.output.strip()[:200])
    print(f"         {sandbox.description}")
    line(None if not (sandbox.network_isolated and sandbox.filesystem_isolated) else True,
         "Sandbox isolation", f"network isolated: {sandbox.network_isolated}; filesystem isolated: {sandbox.filesystem_isolated}")

    for other, other_cfg in config.providers.items():
        if other != name:
            ok, why = config.provider_state(other)
            print(f"       optional provider '{other}' ({other_cfg.type}): {'ready' if ok else why}")
    await harness.aclose()
    print("\nAll required checks passed." if not failures else f"\n{failures} check(s) failed.")
    return 1 if failures else 0


def cmd_worker(args) -> int:
    """Run a worker with no web server. With --cloud it is a cloud worker:
    it continues tasks the user allowed to run in the cloud, sees only the
    files copied to cloud storage, and never touches the PC's folders."""
    from .agent import Harness

    home, config, secret_list = _load(args)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s",
                        handlers=[logging.FileHandler(home / "feura-worker.log", encoding="utf-8")])
    role = "cloud" if args.cloud else "device"

    async def serve() -> None:
        harness = Harness(config, home, role=role, name=args.name or "")
        for value in secret_list:
            harness.redactor.add_secret(value)
        print(f"feura {__version__} worker ({role})\n  data folder : {home}\n  files       : {harness.workspace}\n"
              f"  worker id   : {harness.worker_id}\nPress Ctrl+C to stop.", flush=True)
        try:
            await harness.work(config.server.worker_interval)
        finally:
            await harness.aclose()

    try:
        asyncio.run(serve())
    except KeyboardInterrupt:
        pass
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="feura", description="Local AI assistant with a permissioned agent harness.")
    parser.add_argument("--version", action="version", version=__version__)
    sub = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (("serve", "start the local web app"), ("doctor", "check the installation"),
                            ("worker", "run a background worker without the web app")):
        p = sub.add_parser(name, help=help_text)
        p.add_argument("--home", help="data folder (default: %%LOCALAPPDATA%%\\feura or ~/.feura)")
        p.add_argument("--workspace", help="folder the assistant may work in")
        p.add_argument("--provider", help="provider name from config.toml to use")
        if name == "serve":
            p.add_argument("--port", type=int)
            p.add_argument("--no-browser", action="store_true")
            p.add_argument("--allow-remote", action="store_true", help=argparse.SUPPRESS)
        elif name == "worker":
            p.add_argument("--cloud", action="store_true", help="act as a cloud worker (no access to the PC's folders)")
            p.add_argument("--name", help="name shown under Settings > Devices")
        else:
            p.add_argument("--skip-model", action="store_true", help="do not send a test request to the model")
    args = parser.parse_args(argv)
    if args.command == "serve":
        return cmd_serve(args)
    if args.command == "worker":
        return cmd_worker(args)
    return asyncio.run(_doctor(args))


if __name__ == "__main__":
    sys.exit(main())
