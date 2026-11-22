"""Ollama native API (/api/chat, /api/embed): the default local runtime."""

from __future__ import annotations

import json
from typing import AsyncIterator

from ..types import Message, StreamEvent, ToolCall
from .base import Provider, ProviderError, httpx
from .textcalls import StreamSplitter, bare_json_call, new_call_id


def _arguments_obj(args):
    """Ollama expects tool-call arguments as an object, not a JSON string."""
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


class OllamaProvider(Provider):
    kind = "ollama"

    def __init__(self, name, cfg, api_key=None) -> None:
        super().__init__(name, cfg, api_key)
        self.base_url = (cfg.base_url or "http://127.0.0.1:11434").rstrip("/")
        headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
        self._client = httpx.AsyncClient(
            base_url=self.base_url,
            headers=headers,
            timeout=httpx.Timeout(cfg.request_timeout_seconds, connect=10.0),
            trust_env=not self.is_local,  # never route loopback traffic through a proxy
        )
        self._send_think = cfg.think is not None

    def _convert(self, system: str, messages: list[Message]) -> list[dict]:
        out: list[dict] = [{"role": "system", "content": system}] if system else []
        last_user = max((i for i, m in enumerate(messages) if m.role == "user"), default=-1)
        for i, m in enumerate(messages):
            if m.role == "assistant":
                item: dict = {"role": "assistant", "content": m.content or ""}
                # Reasoning is only useful inside the tool loop it belongs to.
                if m.thinking and i > last_user:
                    item["thinking"] = m.thinking
                if m.tool_calls:
                    item["tool_calls"] = [
                        {"function": {"name": c.name, "arguments": _arguments_obj(c.arguments)}}
                        for c in m.tool_calls
                    ]
                out.append(item)
            elif m.role == "tool":
                out.append({"role": "tool", "content": m.content, "tool_name": m.tool_name or ""})
            else:
                out.append({"role": "user", "content": m.content})
        return out

    async def stream_chat(self, *, system, messages, tools, max_tokens, epoch=0) -> AsyncIterator[StreamEvent]:
        options = {"num_ctx": self.cfg.context_window, "num_predict": max_tokens}
        if self.cfg.temperature is not None:
            options["temperature"] = self.cfg.temperature
        options.update(self.cfg.options or {})
        payload: dict = {
            "model": self.model,
            "messages": self._convert(system, messages),
            "stream": True,
            "options": options,
        }
        if tools:
            payload["tools"] = [
                {"type": "function", "function": {"name": t["name"], "description": t["description"], "parameters": t["parameters"]}}
                for t in tools
            ]
        if self.cfg.keep_alive:
            payload["keep_alive"] = self.cfg.keep_alive
        if self._send_think:
            payload["think"] = bool(self.cfg.think)

        tool_names = {t["name"] for t in tools}
        splitter = StreamSplitter()
        native_calls: list[ToolCall] = []
        visible = ""
        stop_reason = "stop"
        try:
            async with self._client.stream("POST", "/api/chat", json=payload) as resp:
                if resp.status_code != 200:
                    body = (await resp.aread()).decode("utf-8", "replace")
                    if self._send_think and "think" in body.lower() and resp.status_code == 400:
                        # This model has no reasoning mode; stop sending the flag.
                        self._send_think = False
                        async for ev in self.stream_chat(system=system, messages=messages, tools=tools, max_tokens=max_tokens, epoch=epoch):
                            yield ev
                        return
                    raise ProviderError(_explain(resp.status_code, body, self.model), status=resp.status_code,
                                        retryable=resp.status_code >= 500)
                async for line in resp.aiter_lines():
                    if not line.strip():
                        continue
                    try:
                        chunk = json.loads(line)
                    except ValueError:
                        continue
                    if chunk.get("error"):
                        raise ProviderError(f"Ollama error: {chunk['error']}")
                    msg = chunk.get("message") or {}
                    if msg.get("thinking"):
                        yield StreamEvent("thinking", text=msg["thinking"])
                    if msg.get("content"):
                        for kind, text in splitter.feed(msg["content"]):
                            if kind == "text":
                                visible += text
                            yield StreamEvent(kind, text=text)  # type: ignore[arg-type]
                    for tc in msg.get("tool_calls") or []:
                        fn = tc.get("function") or {}
                        native_calls.append(ToolCall(id=tc.get("id") or new_call_id(), name=fn.get("name", ""), arguments=fn.get("arguments", {})))
                    if chunk.get("done"):
                        stop_reason = chunk.get("done_reason") or "stop"
                        yield StreamEvent("usage", input_tokens=chunk.get("prompt_eval_count"), output_tokens=chunk.get("eval_count"))
        except httpx.ConnectError as exc:
            raise ProviderError(
                f"Cannot reach Ollama at {self.base_url}. Is it running? ({exc})", retryable=True
            ) from exc
        except httpx.TimeoutException as exc:
            raise ProviderError(f"Ollama timed out: {exc}", retryable=True) from exc
        except httpx.HTTPError as exc:
            raise ProviderError(f"Ollama connection failed: {exc}", retryable=True) from exc

        for kind, text in splitter.finish():
            if kind == "text":
                visible += text
            yield StreamEvent(kind, text=text)  # type: ignore[arg-type]
        calls = native_calls or splitter.calls
        if not calls:
            bare = bare_json_call(visible, tool_names)
            if bare:
                calls = [bare]
        for call in calls:
            yield StreamEvent("tool_call", call=call)
        if calls:
            stop_reason = "tool_calls"
        detail = ""
        if splitter.unparsed_calls and not calls:
            detail = "model emitted a malformed tool call"
        yield StreamEvent("done", stop_reason=stop_reason, detail=detail)

    async def embed(self, texts, model):
        try:
            resp = await self._client.post("/api/embed", json={"model": model, "input": texts})
        except httpx.HTTPError as exc:
            raise ProviderError(f"Ollama embeddings unreachable: {exc}", retryable=True) from exc
        if resp.status_code != 200:
            raise ProviderError(_explain(resp.status_code, resp.text, model), status=resp.status_code)
        vectors = resp.json().get("embeddings")
        if not isinstance(vectors, list) or len(vectors) != len(texts):
            raise ProviderError("Ollama returned an unexpected embeddings payload")
        return vectors

    async def health(self) -> dict:
        try:
            resp = await self._client.get("/api/tags", timeout=5.0)
            resp.raise_for_status()
            names = [m.get("name", "") for m in resp.json().get("models", [])]
        except Exception as exc:  # noqa: BLE001 - reported, not raised
            return {"ok": False, "detail": f"Ollama not reachable at {self.base_url}: {exc}"}
        wanted = self.model if ":" in self.model else self.model + ":latest"
        if wanted not in names and self.model not in names:
            return {"ok": False, "detail": f"model '{self.model}' is not downloaded (run: ollama pull {self.model})", "models": names}
        info: dict = {"ok": True, "detail": "ready", "models": names}
        try:
            show = await self._client.post("/api/show", json={"model": self.model}, timeout=10.0)
            if show.status_code == 200:
                data = show.json()
                details = data.get("details") or {}
                # Facts reported by the local runtime about the exact weights in use.
                info["model_facts"] = {
                    "parameter_size": details.get("parameter_size", ""),
                    "quantization": details.get("quantization_level", ""),
                    "family": details.get("family", ""),
                    "license": (data.get("license") or "").strip().splitlines()[0][:120] if data.get("license") else "",
                }
                caps = data.get("capabilities")
                if isinstance(caps, list):
                    info["capabilities"] = caps
                    if "tools" not in caps:
                        info["detail"] = "ready, but this model does not advertise tool calling"
        except Exception:  # noqa: BLE001
            pass
        return info

    async def aclose(self) -> None:
        await self._client.aclose()


def _explain(status: int, body: str, model: str) -> str:
    try:
        message = json.loads(body).get("error", body)
    except ValueError:
        message = body
    message = str(message)[:500]
    if status == 404:
        return f"Ollama does not have model '{model}' (run: ollama pull {model}). Server said: {message}"
    return f"Ollama returned HTTP {status}: {message}"
