"""Provider registry. Providers are interchangeable behind one interface."""

from __future__ import annotations

from ..config import Config
from .base import Provider, ProviderError


def build_provider(config: Config, name: str) -> Provider:
    """Construct the named provider, refusing ones that are not configured."""
    usable, reason = config.provider_state(name)
    if not usable:
        raise ProviderError(f"provider '{name}' is not available: {reason}")
    cfg = config.providers[name]
    key = config.api_key(name)
    if cfg.type == "ollama":
        from .ollama import OllamaProvider
        return OllamaProvider(name, cfg, key)
    if cfg.type == "openai_compat":
        from .openai_compat import OpenAICompatProvider
        return OpenAICompatProvider(name, cfg, key)
    if cfg.type == "anthropic":
        from .anthropic_provider import AnthropicProvider
        return AnthropicProvider(name, cfg, key)
    if cfg.type == "mock":
        from .mock import MockProvider
        return MockProvider(name, cfg, key)
    raise ProviderError(f"unknown provider type '{cfg.type}'")


__all__ = ["Provider", "ProviderError", "build_provider"]
