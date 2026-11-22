"""Optional Anthropic (Claude) provider, built on the official SDK.

Disabled until the user enables it in config and sets the API key variable.
The ``anthropic`` package is imported lazily so a local-only install does not
need it.

History rules this adapter follows for current Claude models:
  * the assistant content blocks returned by the API (including signed
    thinking blocks) are stored and replayed unchanged while the conversation
    prefix is unchanged;
  * once the harness rewrites history (compaction bumps the conversation
    ``epoch``), blocks from older epochs are rebuilt from plain text and tool
    calls only, so no thinking block is replayed against an edited prefix;
  * all tool results of one assistant turn go back in a single user message.
"""

from __future__ import annotations

import json
from typing import Any, AsyncIterator

from ..types import Message, StreamEvent, ToolCall
from .base import Provider, ProviderError

FALLBACK_BETA = "server-side-fallback-2026-07-01"


def _tool_input(args: Any) -> dict:
    if isinstance(args, dict):
        return args
    if isinstance(args, str):
        try:
            parsed = json.loads(args)
            if isinstance(parsed, dict):
                return parsed
        except ValueError:
            pass
    return {"_raw": args}


def convert_messages(messages: list[Message], epoch: int) -> list[dict]:
    """Translate harness messages into Messages API ``messages``."""
    out: list[dict] = []

    def push_user(blocks: list[dict]) -> None:
        if out and out[-1]["role"] == "user":
            out[-1]["content"].extend(blocks)
        else:
            out.append({"role": "user", "content": list(blocks)})

    for m in messages:
        if m.role == "user":
            push_user([{"type": "text", "text": m.content or "(empty message)"}])
        elif m.role == "tool":
            block: dict = {"type": "tool_result", "tool_use_id": m.tool_call_id or "", "content": m.content or "(no output)"}
            if m.is_error:
                block["is_error"] = True
            # tool_result blocks must precede any text in the same user turn
            if out and out[-1]["role"] == "user":
                results = [b for b in out[-1]["content"] if b.get("type") == "tool_result"]
                others = [b for b in out[-1]["content"] if b.get("type") != "tool_result"]
                out[-1]["content"] = results + [block] + others
            else:
                out.append({"role": "user", "content": [block]})
        else:
            raw = m.raw or {}
            if raw.get("provider") == "anthropic" and m.epoch == epoch and raw.get("content"):
                content = raw["content"]
            else:
                content = []
                if m.content:
                    content.append({"type": "text", "text": m.content})
                for call in m.tool_calls:
                    content.append({"type": "tool_use", "id": call.id, "name": call.name, "input": _tool_input(call.arguments)})
                if not content:
                    content = [{"type": "text", "text": "(no content)"}]
            out.append({"role": "assistant", "content": content})
    return out


class AnthropicProvider(Provider):
    kind = "anthropic"

    def __init__(self, name, cfg, api_key=None, http_client=None) -> None:
        super().__init__(name, cfg, api_key)
        try:
            import anthropic
        except ImportError as exc:  # pragma: no cover - depends on the install
            raise ProviderError(
                "The 'anthropic' package is not installed. Install it with: pip install anthropic"
            ) from exc
        if not api_key:
            raise ProviderError("Anthropic provider has no API key configured")
        self._sdk = anthropic
        kwargs: dict = {"api_key": api_key, "timeout": cfg.request_timeout_seconds}
        if cfg.base_url:
            kwargs["base_url"] = cfg.base_url
        if http_client is not None:
            kwargs["http_client"] = http_client
        self._client = anthropic.AsyncAnthropic(**kwargs)

    @property
    def is_local(self) -> bool:
        return False

    def _request(self, system: str, messages: list[Message], tools: list[dict], max_tokens: int, epoch: int) -> dict:
        params: dict = {
            "model": self.model,
            "max_tokens": max_tokens,
            "messages": convert_messages(messages, epoch),
        }
        if system:
            params["system"] = system
        if tools:
            params["tools"] = [
                {
                    "name": t["name"],
                    "description": t["description"],
                    "input_schema": t["parameters"],
                    # Stream large inputs (file bodies) as they are generated.
                    # The harness validates every input against its schema.
                    "eager_input_streaming": True,
                }
                for t in tools
            ]
        options = dict(self.cfg.options or {})
        thinking = options.pop("thinking", {"type": "adaptive", "display": "summarized"})
        if thinking:
            params["thinking"] = thinking
        if self.cfg.effort:
            params["output_config"] = {"effort": self.cfg.effort}
        params.update(options)
        return params

    async def stream_chat(self, *, system, messages, tools, max_tokens, epoch=0) -> AsyncIterator[StreamEvent]:
        sdk = self._sdk
        params = self._request(system, messages, tools, max_tokens, epoch)
        if self.cfg.refusal_fallback:
            # If a safety classifier declines the request, the API re-runs it on
            # a fallback model inside the same call instead of just stopping.
            manager = self._client.beta.messages.stream(betas=[FALLBACK_BETA], fallbacks="default", **params)
        else:
            manager = self._client.messages.stream(**params)
        try:
            async with manager as stream:
                async for event in stream:
                    if event.type != "content_block_delta":
                        continue
                    delta = event.delta
                    if delta.type == "text_delta" and delta.text:
                        yield StreamEvent("text", text=delta.text)
                    elif delta.type == "thinking_delta" and delta.thinking:
                        yield StreamEvent("thinking", text=delta.thinking)
                final = await stream.get_final_message()
        except ValueError as exc:
            # Tool-input JSON the SDK could not parse at all; re-issue the turn.
            raise ProviderError(f"Claude produced unparseable tool input: {exc}", retryable=True) from exc
        except sdk.AuthenticationError as exc:
            raise ProviderError("Anthropic rejected the API key (check the configured environment variable)", status=401) from exc
        except sdk.PermissionDeniedError as exc:
            raise ProviderError(f"Anthropic denied access: {exc.message}", status=403) from exc
        except sdk.NotFoundError as exc:
            raise ProviderError(f"Anthropic does not know model '{self.model}': {exc.message}", status=404) from exc
        except sdk.RateLimitError as exc:
            raise ProviderError("Anthropic rate limit reached; try again shortly", status=429, retryable=True) from exc
        except sdk.BadRequestError as exc:
            raise ProviderError(f"Anthropic rejected the request: {exc.message}", status=400) from exc
        except sdk.APIStatusError as exc:
            raise ProviderError(f"Anthropic API error {exc.status_code}: {exc.message}", status=exc.status_code,
                                retryable=exc.status_code >= 500) from exc
        except sdk.APIConnectionError as exc:
            raise ProviderError(f"Cannot reach the Anthropic API: {exc}", retryable=True) from exc

        usage = final.usage
        input_tokens = (usage.input_tokens or 0) + (getattr(usage, "cache_read_input_tokens", 0) or 0) + (
            getattr(usage, "cache_creation_input_tokens", 0) or 0)
        yield StreamEvent("usage", input_tokens=input_tokens, output_tokens=usage.output_tokens)

        content = final.to_dict().get("content", [])
        raw = {"provider": "anthropic", "model": final.model, "content": content}
        stop = final.stop_reason or "stop"
        tool_uses = [b for b in final.content if b.type == "tool_use"]

        if stop == "refusal":
            details = getattr(final, "stop_details", None)
            category = getattr(details, "category", None) or "unspecified"
            yield StreamEvent("done", stop_reason="refusal", raw=raw,
                              detail=f"Claude declined this request (category: {category}).")
            return
        if stop == "max_tokens":
            # A truncated tool input parses as a valid partial object: never run it.
            detail = "output limit reached" + ("; an incomplete tool call was discarded" if tool_uses else "")
            if tool_uses:
                raw = None  # do not replay a turn whose tool_use has no result
            yield StreamEvent("done", stop_reason="length", raw=raw, detail=detail)
            return
        for block in tool_uses:
            yield StreamEvent("tool_call", call=ToolCall(id=block.id, name=block.name, arguments=block.input))
        yield StreamEvent("done", stop_reason="tool_calls" if tool_uses else "stop", raw=raw)

    async def health(self) -> dict:
        sdk = self._sdk
        try:
            info = await self._client.models.retrieve(self.model)
        except sdk.AuthenticationError:
            return {"ok": False, "detail": "Anthropic rejected the API key"}
        except sdk.NotFoundError:
            return {"ok": False, "detail": f"model '{self.model}' was not found"}
        except sdk.APIStatusError as exc:
            return {"ok": False, "detail": f"Anthropic API error {exc.status_code}"}
        except sdk.APIConnectionError as exc:
            return {"ok": False, "detail": f"cannot reach the Anthropic API: {exc}"}
        return {"ok": True, "detail": "ready", "models": [getattr(info, "id", self.model)]}

    async def aclose(self) -> None:
        await self._client.close()
