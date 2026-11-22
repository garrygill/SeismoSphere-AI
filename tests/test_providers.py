"""Provider adapters against canned HTTP responses, and text tool-call recovery."""

import json

import httpx2 as httpx
import pytest

from conftest import run
from feura.config import ProviderConfig, load_config
from feura.providers import ProviderError, build_provider
from feura.providers.anthropic_provider import convert_messages
from feura.providers.ollama import OllamaProvider
from feura.providers.openai_compat import OpenAICompatProvider
from feura.providers.textcalls import StreamSplitter, bare_json_call
from feura.types import Message, ToolCall

TOOLS = [{"name": "read_file", "description": "Read", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}]


async def collect(provider, messages=None):
    messages = messages or [Message(role="user", content="hi")]
    return [e async for e in provider.stream_chat(system="SYS", messages=messages, tools=TOOLS, max_tokens=256)]


def test_stream_splitter_handles_tags_split_across_chunks():
    splitter = StreamSplitter()
    out = []
    for piece in ["Sure. <thi", "nk>plan the", " edit</think>Now <tool_", 'call>{"name": "read_file", "argu',
                  'ments": {"path": "a.py"}}</tool_call> trailing']:
        out += splitter.feed(piece)
    out += splitter.finish()
    text = "".join(t for kind, t in out if kind == "text")
    thinking = "".join(t for kind, t in out if kind == "thinking")
    assert text == "Sure. Now  trailing" and thinking == "plan the edit"
    assert splitter.calls[0].name == "read_file" and splitter.calls[0].arguments == {"path": "a.py"}


def test_stream_splitter_passes_ordinary_angle_brackets():
    splitter = StreamSplitter()
    out = splitter.feed("if a < b and b > c: <div>") + splitter.finish()
    assert "".join(t for _, t in out) == "if a < b and b > c: <div>" and not splitter.calls


def test_bare_json_call_only_for_known_tools():
    assert bare_json_call('{"name": "read_file", "arguments": {"path": "x"}}', {"read_file"}).name == "read_file"
    assert bare_json_call('{"name": "rm_rf", "arguments": {}}', {"read_file"}) is None
    assert bare_json_call("The answer is {\"name\": 1}", {"read_file"}) is None


def test_ollama_streaming_tool_calls_and_thinking():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        lines = [
            {"message": {"role": "assistant", "content": "", "thinking": "need the file"}, "done": False},
            {"message": {"role": "assistant", "content": "Reading "}, "done": False},
            {"message": {"role": "assistant", "content": "it.", "tool_calls": [{"function": {"name": "read_file", "arguments": {"path": "a.py"}}}]}, "done": False},
            {"message": {"role": "assistant", "content": ""}, "done": True, "done_reason": "stop", "prompt_eval_count": 321, "eval_count": 12},
        ]
        return httpx.Response(200, content="\n".join(json.dumps(line) for line in lines).encode())

    provider = OllamaProvider("ollama", ProviderConfig(type="ollama", enabled=True, model="qwen3.5:9b", context_window=16384, think=False))
    provider._client = httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url="http://127.0.0.1:11434")
    history = [Message(role="user", content="read a.py"),
               Message(role="assistant", content="", tool_calls=[ToolCall("c1", "read_file", '{"path": "a.py"}')]),
               Message(role="tool", content="print(1)", tool_call_id="c1", tool_name="read_file")]
    events = run(collect(provider, history))
    kinds = [e.type for e in events]
    assert kinds == ["thinking", "text", "text", "usage", "tool_call", "done"]
    assert events[4].call.arguments == {"path": "a.py"} and events[-1].stop_reason == "tool_calls"
    assert events[3].input_tokens == 321
    body = seen["body"]
    assert body["think"] is False and body["options"]["num_ctx"] == 16384 and body["stream"] is True
    assert body["messages"][0] == {"role": "system", "content": "SYS"}
    assert body["messages"][2]["tool_calls"][0]["function"]["arguments"] == {"path": "a.py"}   # object, not string
    assert body["messages"][3] == {"role": "tool", "content": "print(1)", "tool_name": "read_file"}
    assert body["tools"][0]["function"]["name"] == "read_file"


def test_ollama_errors_are_explained():
    def missing(request):
        return httpx.Response(404, json={"error": "model 'qwen3.5:9b' not found"})

    provider = OllamaProvider("ollama", ProviderConfig(type="ollama", enabled=True, model="qwen3.5:9b"))
    provider._client = httpx.AsyncClient(transport=httpx.MockTransport(missing), base_url="http://127.0.0.1:11434")
    with pytest.raises(ProviderError, match="ollama pull qwen3.5:9b"):
        run(collect(provider))

    def refuse(request):
        raise httpx.ConnectError("connection refused")

    provider._client = httpx.AsyncClient(transport=httpx.MockTransport(refuse), base_url="http://127.0.0.1:11434")
    with pytest.raises(ProviderError) as info:
        run(collect(provider))
    assert info.value.retryable and "Is it running" in str(info.value)
    assert run(provider.health())["ok"] is False


def test_openai_compatible_streaming_assembles_partial_tool_calls():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        seen["auth"] = request.headers.get("authorization")
        chunks = [
            {"choices": [{"delta": {"role": "assistant", "reasoning_content": "think"}}]},
            {"choices": [{"delta": {"content": "On it."}}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "id": "call_9", "function": {"name": "read_file", "arguments": "{\"pa"}}]}}]},
            {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": "th\": \"a.py\"}"}}]}, "finish_reason": "tool_calls"}]},
            {"choices": [], "usage": {"prompt_tokens": 50, "completion_tokens": 7}},
        ]
        body = "".join(f"data: {json.dumps(c)}\n\n" for c in chunks) + "data: [DONE]\n\n"
        return httpx.Response(200, content=body.encode(), headers={"content-type": "text/event-stream"})

    cfg = ProviderConfig(type="openai_compat", enabled=True, model="local", base_url="http://127.0.0.1:8080/v1")
    provider = OpenAICompatProvider("llamacpp", cfg, "key-123456")
    provider._client = httpx.AsyncClient(transport=httpx.MockTransport(handler), base_url=cfg.base_url,
                                         headers={"Authorization": "Bearer key-123456"})
    events = run(collect(provider))
    assert [e.type for e in events] == ["thinking", "text", "usage", "tool_call", "done"]
    assert events[3].call.id == "call_9" and events[3].call.arguments == {"path": "a.py"}
    assert seen["body"]["max_tokens"] == 256 and seen["body"]["tools"][0]["type"] == "function"
    assert seen["auth"] == "Bearer key-123456" and provider.is_local


def test_anthropic_message_conversion_rules():
    raw = {"provider": "anthropic", "model": "claude-opus-5-5", "content": [
        {"type": "thinking", "thinking": "t", "signature": "sig"}, {"type": "text", "text": "Reading."},
        {"type": "tool_use", "id": "toolu_1", "name": "read_file", "input": {"path": "a"}},
        {"type": "tool_use", "id": "toolu_2", "name": "read_file", "input": {"path": "b"}}]}
    history = [
        Message(role="user", content="read both"),
        Message(role="assistant", content="Reading.", raw=raw, epoch=3,
                tool_calls=[ToolCall("toolu_1", "read_file", {"path": "a"}), ToolCall("toolu_2", "read_file", {"path": "b"})]),
        Message(role="tool", content="A", tool_call_id="toolu_1", tool_name="read_file"),
        Message(role="tool", content="boom", tool_call_id="toolu_2", tool_name="read_file", is_error=True),
        Message(role="user", content="thanks"),
    ]
    same = convert_messages(history, epoch=3)
    assert same[1]["content"] == raw["content"]                       # replayed unchanged, thinking included
    results = same[2]["content"]
    assert [b["type"] for b in results] == ["tool_result", "tool_result", "text"]   # one user turn, results first
    assert results[1]["is_error"] is True and [m["role"] for m in same] == ["user", "assistant", "user"]
    later = convert_messages(history, epoch=4)                        # history was rewritten since
    assert [b["type"] for b in later[1]["content"]] == ["text", "tool_use", "tool_use"]


def test_cloud_providers_stay_disabled_until_configured(tmp_path, monkeypatch):
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    config = load_config(tmp_path / "home")
    assert config.active_provider == "ollama" and config.providers["ollama"].enabled
    for name in ("anthropic", "openai", "llamacpp"):
        assert config.provider_state(name)[0] is False
        with pytest.raises(ProviderError):
            build_provider(config, name)
    # enabling alone is not enough: the key must be present too
    config.providers["anthropic"].enabled = True
    assert "ANTHROPIC_API_KEY is not set" in config.provider_state("anthropic")[1]
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test-000000000000000000")
    assert config.provider_state("anthropic") == (True, "ready")
    assert "sk-ant" not in (tmp_path / "home" / "config.toml").read_text()
