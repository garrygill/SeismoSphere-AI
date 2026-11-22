"""Helpers shared by the tests of durable jobs, Helpers, shares and Proactive Mode."""

from __future__ import annotations

import asyncio
import socketserver
import threading
import time

from feura import jobs
from feura.agent import Harness
from feura.providers.mock import MockProvider


async def until(predicate, timeout: float = 15.0, step: float = 0.01):
    """Wait until ``predicate()`` is truthy and return its value."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        await asyncio.sleep(step)
    raise AssertionError("the expected state was not reached in time")


async def settle(harness, cid: str, timeout: float = 20.0) -> None:
    """Wait until this worker has no attempt in progress for the conversation."""
    await until(lambda: cid not in harness.active, timeout)


async def job_in(harness, job_id: str, *states: str, timeout: float = 15.0) -> dict:
    return await until(lambda: (lambda j: j if j and j["state"] in states else None)(jobs.get(harness.store, job_id)), timeout)


async def crash(harness) -> None:
    """The worker dies: its tasks vanish without anybody pressing Stop, and
    its heartbeat ends. Nothing is cleaned up on purpose."""
    tasks = [r.task for r in harness.active.values() if r.task]
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    jobs.retire_worker(harness.store, harness.worker_id)


def cloud_worker(device: Harness, script=None) -> tuple[Harness, MockProvider]:
    """A cloud-role worker sharing the device's data folder."""
    provider = MockProvider("mock", device.config.providers["mock"], script=script or [])
    return Harness(device.config, device.home, provider=provider, role="cloud"), provider


def actions_of(harness, cid: str, tool: str) -> list[dict]:
    return [a for a in harness.store.list_actions(cid) if a["tool"] == tool]


def pending(harness, cid: str) -> list[dict]:
    return harness.approvals.pending_for(cid)


class SmtpStub:
    """A tiny SMTP server on localhost. ``mode``: "ok" accepts mail, "drop"
    closes the connection after the message body without answering, "hang"
    holds the connection until ``release`` is set and then drops it."""

    def __init__(self) -> None:
        self.messages: list[str] = []
        self.recipients: list[str] = []
        self.mode = "ok"
        self.release = threading.Event()
        stub = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self) -> None:
                def say(line: str) -> None:
                    self.wfile.write(line.encode() + b"\r\n")
                    self.wfile.flush()

                say("220 stub ESMTP")
                while True:
                    line = self.rfile.readline()
                    if not line:
                        return
                    command = line.decode("utf-8", "replace").strip()
                    upper = command.upper()
                    if upper.startswith(("EHLO", "HELO")):
                        say("250 stub")
                    elif upper.startswith("MAIL FROM"):
                        say("250 OK")
                    elif upper.startswith("RCPT TO"):
                        stub.recipients.append(command.split(":", 1)[1].strip(" <>"))
                        say("250 OK")
                    elif upper == "DATA":
                        say("354 end with <CRLF>.<CRLF>")
                        body = b""
                        while True:
                            chunk = self.rfile.readline()
                            if not chunk or chunk == b".\r\n":
                                break
                            body += chunk
                        stub.messages.append(body.decode("utf-8", "replace"))
                        if stub.mode == "drop":
                            return
                        if stub.mode == "hang":
                            stub.release.wait(20)
                            return
                        say("250 queued")
                    elif upper == "QUIT":
                        say("221 bye")
                        return
                    elif upper in ("NOOP", "RSET"):
                        say("250 OK")
                    else:
                        say("502 not implemented")

        class Server(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self.server = Server(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.release.set()
        self.server.shutdown()
        self.server.server_close()
