"""Shared test helpers. Tests drive the real harness with a scripted provider."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from feura.agent import Harness  # noqa: E402
from feura.config import load_config  # noqa: E402
from feura.providers.mock import MockProvider  # noqa: E402


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def make_harness(tmp_path):
    created: list[Harness] = []

    def factory(script=None, overrides=None):
        home = tmp_path / "home"
        base = {
            "active_provider": "mock",
            "providers": {"mock": {"type": "mock", "enabled": True, "model": "scripted", "context_window": 8192,
                                   "max_output_tokens": 1024}},
            "embeddings": {"enabled": False},
            "workspace": {"path": str(tmp_path / "ws")},
            "agent": {"provider_retries": 1},
        }
        for key, value in (overrides or {}).items():
            if isinstance(value, dict) and isinstance(base.get(key), dict):
                base[key] = {**base[key], **value}
            else:
                base[key] = value
        config = load_config(home, base)
        provider = MockProvider("mock", config.providers["mock"], script=script or [])
        harness = Harness(config, home, provider=provider)
        created.append(harness)
        return harness, provider

    yield factory
    for harness in created:
        try:
            harness.store.close()
        except Exception:
            pass


async def drive(harness, cid, text, on_approval=None, on_event=None, timeout=40):
    """Send one user message and consume events until the run finishes.

    ``on_approval(event)`` returns ("approve"|"deny", scope) or None to leave
    the approval pending (the test then resolves or cancels it itself).
    """
    run_obj = harness.start_run(cid, text)
    events: list[dict] = []

    async def consume():
        async for event in run_obj.subscribe():
            events.append(event)
            if event["type"] == "approval_required" and on_approval is not None:
                answer = on_approval(event)
                if answer:
                    harness.approvals.resolve(event["approval_id"], *answer)
            if on_event is not None:
                result = on_event(event, run_obj)
                if asyncio.iscoroutine(result):
                    await result

    await asyncio.wait_for(consume(), timeout)
    return run_obj, events


def of_type(events, kind):
    return [e for e in events if e["type"] == kind]


def tool_messages(harness, cid):
    return [m for m in harness.store.get_messages(cid) if m.role == "tool"]


def make_pdf(pages: list[str]) -> bytes:
    """A minimal valid PDF with one line of text per page."""
    objects: list[bytes] = []
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(len(pages)))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kids}] /Count {len(pages)} >>".encode())
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    for i, text in enumerate(pages):
        safe = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = f"BT /F1 12 Tf 72 720 Td ({safe}) Tj ET".encode()
        objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {5 + 2 * i} 0 R "
                       f"/Resources << /Font << /F1 3 0 R >> >> >>".encode())
        objects.append(b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream")
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode() + b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    return bytes(out)
