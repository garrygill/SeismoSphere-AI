"""OpenAI-compatible chat completions.

Covers local servers (llama.cpp ``llama-server``, LM Studio, vLLM) and, when
explicitly enabled with a key, hosted APIs that speak the same protocol.
"""

from __future__ import annotations

import json
from typing import AsyncIterator
from urllib.parse import urlparse

from ..types import Message, StreamEvent, ToolCall
from .base import Provider, ProviderError, httpx
from .textcalls import StreamSplitter, bare_json_call, new_call_id


def _arguments_str(args) -> str:
    return args if isinstance(args, str) else json.dumps(args, ensure_ascii=False)


class OpenAICompatProvider(Provider):
    kind = "openai_compat"

    def __init__(self, name, cfg, api_key=None) -> None:
        super().__init__(name, cfg, api_key)
        self.base_url = cfg.base_url.rstrip("/")
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            headers=headers,
            timeout=httpx.Timeout(cfg.request_timeout_seconds, connect=10.0),
            trust_env=not self.is_local,
        )
        self._hosted_openai = (urlparse(self.base_url).hostname or "") == "api.openai.com"

    def _convert(self, system: str, messages: list[Message]) -> list[dict]:
        out: list[dict] = [{"role": "system", "content": system}] if system else []
        for m in messages:
            if m.role == "assistant":
                item: dict = {"role": "assistant", "content": (m.content or None) if m.tool_calls else m.content}
                if m.tool_calls:
                    item["tool_calls"] = [
                        {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": _arguments_str(c.arguments)}}
                        for c in m.tool_calls
                    ]
                out.append(item)
            elif m.role == "tool":
                out.append({"role": "tool", "tool_call_id": m.tool_call_id or "", "content": m.content})
            else:
                out.append({"role": "user", "content": m.content})
        return out

    async def stream_chat(self, *, system, messages, tools, max_tokens, epoch=0) -> AsyncIterator[StreamEvent]:
        payload: dict = {
            "model": self.model,
            "messages": self._convert(system, messages),
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        payload["max_completion_tokens" if self._hosted_openai else "max_tokens"] = max_tokens
        if self.cfg.temperature is not None:
            payload["temperature"] = self.cfg.temperature
        if tools:
            payload["tools"] = [
                {"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["parameters"]}}
                for t in tools
            ]
        payload.update(self.cfg.options or {})

        tool_names = {t["name"] for t in tools}
        splitter = StreamSplitter()
        partial: dict[int, dict] = {}
        visible = ""
        stop_reason = "stop"
        try:
            async with self._client.stream("POST", "/chat/completions", json=payload) as resp:
                if resp.status_code != 200:
                    body = (await resp.aread()).decode("utf-8", "replace")[:600]
                    raise ProviderError(
                        f"{self.name} returned HTTP {resp.status_code}: {body}",
                        status=resp.status_code,
                        retryable=resp.status_code >= 500 or resp.status_code == 429,
                    )
                async for line in resp.aiter_lines():
                    line = line.strip()
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    try:
                        chunk = json.loads(data)
                    except ValueError:
                        continue
                    if chunk.get("error"):
                        err = chunk["error"]
                        raise ProviderError(f"{self.name} error: {err.get('message', err) if isinstance(err, dict) else err}")
                    usage = chunk.get("usage")
                    if usage:
                        yield StreamEvent("usage", input_tokens=usage.get("prompt_tokens"), output_tokens=usage.get("completion_tokens"))
                    for choice in chunk.get("choices") or []:
                        delta = choice.get("delta") or {}
                        reasoning = delta.get("reasoning_content") or delta.get("reasoning")
                        if isinstance(reasoning, str) and reasoning:
                            yield StreamEvent("thinking", text=reasoning)
                        content = delta.get("content")
                        if isinstance(content, str) and content:
                            for kind, text in splitter.feed(content):
                                if kind == "text":
                                    visible += text
                                yield StreamEvent(kind, text=text)  # type: ignore[arg-type]
                        for tc in delta.get("tool_calls") or []:
                            slot = partial.setdefault(tc.get("index", 0), {"id": "", "name": "", "arguments": ""})
                            if tc.get("id"):
                                slot["id"] = tc["id"]
                            fn = tc.get("function") or {}
                            if fn.get("name"):
                                slot["name"] += fn["name"]
                            if isinstance(fn.get("arguments"), str):
                                slot["arguments"] += fn["arguments"]
                            elif isinstance(fn.get("arguments"), dict):
                                slot["arguments"] = json.dumps(fn["arguments"])
                        if choice.get("finish_reason"):
                            stop_reason = choice["finish_reason"]
        except httpx.ConnectError as exc:
            raise ProviderError(f"Cannot reach {self.name} at {self.base_url}: {exc}", retryable=True) from exc
        except httpx.TimeoutException as exc:
            raise ProviderError(f"{self.name} timed out: {exc}", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(f"{self.name} connection failed: {exc}", retryable=True) from exc

        for kind, text in splitter.finish():
            if kind == "text":
                visible += text
            yield StreamEvent(kind, text=text)  # type: ignore[arg-type]
        calls: list[ToolCall] = []
        for index in sorted(partial):
            slot = partial[index]
            raw_args = slot["arguments"]
            try:
                args = json.loads(raw_args) if raw_args.strip() else {}
            except ValueError:
                args = raw_args  # the harness reports the invalid JSON to the model
            calls.append(ToolCall(id=slot["id"] or new_call_id(), name=slot["name"], arguments=args))
        if not calls:
            calls = list(splitter.calls)
        if not calls:
            bare = bare_json_call(visible, tool_names)
            if bare:
                calls = [bare]
        for call in calls:
            yield StreamEvent("tool_call", call=call)
        if calls:
            stop_reason = "tool_calls"
        yield StreamEvent("done", stop_reason=stop_reason)

    async def embed(self, texts, model):
        try:
            resp = await self._client.post("/embeddings", json={"model": model, "input": texts})
        except httpx.HTTPError as exc:
            raise ProviderError(f"{self.name} embeddings unreachable: {exc}", retryable=True) from exc
        if resp.status_code != 200:
            raise ProviderError(f"{self.name} embeddings HTTP {resp.status_code}: {resp.text[:300]}", status=resp.status_code)
        data = sorted(resp.json().get("data", []), key=lambda d: d.get("index", 0))
        vectors = [d.get("embedding") for d in data]
        if len(vectors) != len(texts):
            raise ProviderError(f"{self.name} returned an unexpected embeddings payload")
        return vectors

    async def health(self) -> dict:
        try:
            resp = await self._client.get("/models", timeout=5.0)
        except Exception as exc:  # noqa: BLE001
            return {"ok": False, "detail": f"{self.name} not reachable at {self.base_url}: {exc}"}
        if resp.status_code in (401, 403):
            return {"ok": False, "detail": f"{self.name} rejected the API key (HTTP {resp.status_code})"}
        if resp.status_code != 200:
            return {"ok": False, "detail": f"{self.name} returned HTTP {resp.status_code}"}
        try:
            names = [m.get("id", "") for m in resp.json().get("data", [])]
        except ValueError:
            names = []
        return {"ok": True, "detail": "ready", "models": names}

    async def aclose(self) -> None:
        await self._client.aclose()
