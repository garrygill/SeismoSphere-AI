"""Configuration: one TOML file in the feura home directory plus defaults.

Secrets are never stored in the config file. A provider names the
*environment variable* that holds its key (``api_key_env``); keys can also be
placed in ``secrets.env`` next to the config, which is loaded into the process
environment at startup and registered with the log redactor.
"""

from __future__ import annotations

import os
import tomllib
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


def default_home() -> Path:
    """Directory holding config, database, logs and checkpoints.

    It is deliberately outside any workspace, and the permission engine
    refuses every tool access to it, so the model cannot edit its own rules.
    """
    env = os.environ.get("FEURA_HOME")
    if env:
        return Path(env).expanduser()
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
        return Path(base) / "feura"
    return Path.home() / ".feura"


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ServerConfig(_Model):
    host: str = "127.0.0.1"
    port: int = 8765
    open_browser: bool = True
    worker_interval: float = 2.0   # seconds between worker rounds (leases, schedules, watched folders)


class WorkspaceConfig(_Model):
    # The single directory the assistant may work in without asking.
    path: str = ""


class ProviderConfig(_Model):
    type: Literal["ollama", "openai_compat", "anthropic", "mock"]
    enabled: bool = False
    base_url: str = ""
    model: str = ""
    # Name of the environment variable holding the API key (never the key).
    api_key_env: str = ""
    # Tokens the harness budgets for this model (prompt + answer).
    context_window: int = 8192
    max_output_tokens: int = 2048
    temperature: float | None = None
    # Ollama: enable/disable model reasoning where the model supports it.
    think: bool | None = None
    # Anthropic: output_config.effort (low | medium | high | xhigh | max).
    effort: str | None = None
    # Anthropic: let the API re-run a safety-declined request on a fallback model.
    refusal_fallback: bool = True
    request_timeout_seconds: float = 600.0
    keep_alive: str | None = None
    # Extra runtime options passed through to the provider (e.g. Ollama options).
    options: dict = Field(default_factory=dict)


class EmbeddingsConfig(_Model):
    enabled: bool = True
    provider: str = "ollama"
    model: str = "nomic-embed-text"
    batch_size: int = 16


class AgentConfig(_Model):
    max_steps: int = 30                 # model calls per user request
    max_tool_calls: int = 80            # tool executions per user request
    max_run_seconds: int = 1800         # wall-clock limit per user request
    tool_timeout_seconds: int = 120     # default limit for one tool execution
    max_tool_output_chars: int = 12000  # per tool result sent to the model
    max_identical_calls: int = 3        # same call + same result before the loop guard fires
    max_consecutive_errors: int = 8     # failing tool calls in a row before the run stops
    compact_threshold: float = 0.75     # fraction of the prompt budget that triggers compaction
    keep_recent_messages: int = 8       # messages kept verbatim when summarising
    approval_timeout_seconds: int = 0   # 0 = wait until the user decides
    provider_retries: int = 2


class PermissionsConfig(_Model):
    # default  - reads + reversible workspace edits run; everything else asks.
    # readonly - nothing that writes, executes or deletes may run at all.
    mode: Literal["default", "readonly"] = "default"
    # readonly  - only allow-listed read-only commands run without approval.
    # sandboxed - additionally run unclassified commands unprompted, but only
    #             when the active sandbox isolates filesystem and network.
    # never     - every terminal command asks.
    terminal_auto_allow: Literal["readonly", "sandboxed", "never"] = "readonly"
    # provenance - fetch without asking only URLs the user typed or that came
    #              from search results / fetched pages; others ask.
    web_fetch: Literal["provenance", "ask", "allow"] = "provenance"
    extra_readonly_commands: list[str] = Field(default_factory=list)


class SandboxConfig(_Model):
    backend: Literal["auto", "docker", "restricted"] = "auto"
    docker_image: str = "python:3.12-slim"
    docker_network: bool = False
    memory_mb: int = 2048
    cpus: float = 2.0
    max_processes: int = 128
    # Permit commands when OS-level containment could not be applied.
    allow_degraded: bool = False
    shell: Literal["auto", "powershell", "cmd", "sh"] = "auto"
    # Extra environment variable names passed into sandboxed commands.
    env_passthrough: list[str] = Field(default_factory=list)


class WebConfig(_Model):
    enabled: bool = True
    search_backend: Literal["duckduckgo", "searxng", "brave"] = "duckduckgo"
    searxng_url: str = ""
    brave_api_key_env: str = "BRAVE_API_KEY"
    max_fetch_bytes: int = 2_000_000
    timeout_seconds: float = 20.0
    max_redirects: int = 5
    # Only for tests / trusted intranets: allow loopback and private addresses.
    allow_private_hosts: bool = False
    user_agent: str = "Mozilla/5.0 (compatible; feura/0.1)"


class KnowledgeConfig(_Model):
    chunk_chars: int = 1200
    chunk_overlap: int = 150
    max_file_mb: int = 25
    top_k: int = 5


class Config(_Model):
    server: ServerConfig = Field(default_factory=ServerConfig)
    workspace: WorkspaceConfig = Field(default_factory=WorkspaceConfig)
    active_provider: str = "ollama"
    providers: dict[str, ProviderConfig] = Field(default_factory=dict)
    embeddings: EmbeddingsConfig = Field(default_factory=EmbeddingsConfig)
    agent: AgentConfig = Field(default_factory=AgentConfig)
    permissions: PermissionsConfig = Field(default_factory=PermissionsConfig)
    sandbox: SandboxConfig = Field(default_factory=SandboxConfig)
    web: WebConfig = Field(default_factory=WebConfig)
    knowledge: KnowledgeConfig = Field(default_factory=KnowledgeConfig)

    # ---- provider availability -------------------------------------------------

    def provider_state(self, name: str) -> tuple[bool, str]:
        """Return (usable, reason). Cloud providers stay off until configured."""
        cfg = self.providers.get(name)
        if cfg is None:
            return False, "not defined in config"
        if not cfg.enabled:
            return False, "disabled (set enabled = true in config.toml)"
        if cfg.type != "mock" and not cfg.model:
            return False, "no model configured"
        if cfg.api_key_env and not os.environ.get(cfg.api_key_env):
            return False, f"environment variable {cfg.api_key_env} is not set"
        if cfg.type == "anthropic" and not cfg.api_key_env:
            return False, "api_key_env is not set"
        return True, "ready"

    def api_key(self, name: str) -> str | None:
        cfg = self.providers.get(name)
        if cfg is None or not cfg.api_key_env:
            return None
        return os.environ.get(cfg.api_key_env) or None


DEFAULT_MODEL = "qwen3.5:9b"

DEFAULT_CONFIG_TOML = f'''# feura configuration. Restart the app after editing.
# API keys are NEVER written here: put them in environment variables, or in
# the file "secrets.env" in this folder as lines like  OPENAI_API_KEY=...

active_provider = "ollama"

[server]
host = "127.0.0.1"      # keep on loopback; this app has no multi-user security
port = 8765
open_browser = true

[workspace]
# The one folder the assistant may read and edit without asking.
# Empty = "workspace" folder inside the feura home directory.
path = ""

# ---- Local model (default, no API key, no cost) ------------------------------
[providers.ollama]
type = "ollama"
enabled = true
base_url = "http://127.0.0.1:11434"
model = "{DEFAULT_MODEL}"
context_window = 16384      # also sent to Ollama as num_ctx
max_output_tokens = 4096
think = false               # set true to let reasoning models think (slower)

# ---- Any OpenAI-compatible local server (llama.cpp llama-server, LM Studio) --
[providers.llamacpp]
type = "openai_compat"
enabled = false
base_url = "http://127.0.0.1:8080/v1"
model = "local-model"
context_window = 16384
max_output_tokens = 4096

# ---- Optional cloud providers: stay disabled until you enable them AND set
# ---- the named environment variable. Nothing is sent to them otherwise. ------
[providers.openai]
type = "openai_compat"
enabled = false
base_url = "https://api.openai.com/v1"
api_key_env = "OPENAI_API_KEY"
model = ""                  # set the model id you want to pay for
context_window = 128000
max_output_tokens = 8192

[providers.anthropic]
type = "anthropic"
enabled = false
api_key_env = "ANTHROPIC_API_KEY"
model = "claude-opus-5-5"
context_window = 200000
max_output_tokens = 16000
effort = "high"

[embeddings]
enabled = true              # semantic search; falls back to keyword search if unavailable
provider = "ollama"
model = "nomic-embed-text"

[agent]
max_steps = 30
max_tool_calls = 80
max_run_seconds = 1800
tool_timeout_seconds = 120

[permissions]
mode = "default"                  # default | readonly
terminal_auto_allow = "readonly"  # readonly | sandboxed | never
web_fetch = "provenance"          # provenance | ask | allow

[sandbox]
backend = "auto"                  # auto | docker | restricted
docker_image = "python:3.12-slim"
docker_network = false
memory_mb = 2048

[web]
enabled = true
search_backend = "duckduckgo"     # duckduckgo | searxng | brave
searxng_url = ""
'''


def _deep_merge(base: dict, override: dict) -> dict:
    out = dict(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def load_secrets_env(home: Path) -> list[str]:
    """Load KEY=VALUE lines from secrets.env into the environment.

    Returns the secret values so the caller can register them for redaction.
    Existing environment variables win.
    """
    values: list[str] = []
    path = home / "secrets.env"
    if not path.is_file():
        return values
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key, value = key.strip(), value.strip().strip('"').strip("'")
        if not key or not value:
            continue
        os.environ.setdefault(key, value)
        values.append(os.environ[key])
    return values


def load_config(home: Path, overrides: dict | None = None, *, create: bool = True) -> Config:
    """Read ``config.toml`` from *home*, creating a commented default if absent."""
    home.mkdir(parents=True, exist_ok=True)
    path = home / "config.toml"
    if not path.exists() and create:
        path.write_text(DEFAULT_CONFIG_TOML, encoding="utf-8")
    data = tomllib.loads(DEFAULT_CONFIG_TOML)
    if path.exists():
        data = _deep_merge(data, tomllib.loads(path.read_text(encoding="utf-8")))
    if overrides:
        data = _deep_merge(data, overrides)
    config = Config.model_validate(data)
    if not config.workspace.path:
        config.workspace.path = str(home / "workspace")
    return config


def secret_values(config: Config) -> list[str]:
    """Every configured key value currently present in the environment."""
    names = {p.api_key_env for p in config.providers.values() if p.api_key_env}
    if config.web.brave_api_key_env:
        names.add(config.web.brave_api_key_env)
    return [os.environ[n] for n in names if os.environ.get(n)]
