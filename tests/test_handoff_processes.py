"""Handoff between real processes: the PC's server is killed mid-task, a cloud
worker (a second process) continues or waits, and the PC comes back.

These start `python -m feura serve` and `python -m feura worker --cloud` as
subprocesses sharing one data folder, and wait for real lease expiry, so each
takes about half a minute.
"""

from __future__ import annotations

import http.cookiejar
import json
import os
import re
import signal
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
RULES = {"rules": [
    {"when": "report", "steps": [
        {"tool_calls": [{"name": "save_document", "arguments": {"title": "Report", "content": "First draft."}}]},
        {"delay_before": 5, "text": "The report is saved."}]},
    {"when": "terminal", "steps": [
        {"tool_calls": [{"name": "save_document", "arguments": {"title": "Notes", "content": "Notes."}}]},
        {"delay_before": 5, "tool_calls": [{"name": "run_command", "arguments": {"command": "echo handoff-ok"}}]},
        {"text": "Ran it."}]},
]}


def interrupt(proc: subprocess.Popen) -> None:
    """Stop a process we started. Ctrl+C where it can be sent; Popen cannot
    send SIGINT on Windows, so the process is ended there instead."""
    if os.name == "nt":
        proc.terminate()
    else:
        proc.send_signal(signal.SIGINT)


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class Site:
    """The PC: a feura server process plus a browser-like HTTP client."""

    def __init__(self, home: Path, port: int) -> None:
        self.home, self.port = home, port
        self.proc: subprocess.Popen | None = None
        self.base = f"http://127.0.0.1:{port}"
        self.http = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))

    def start(self) -> None:
        self.proc = subprocess.Popen([sys.executable, "-u", "-m", "feura", "serve", "--home", str(self.home), "--no-browser",
                                      "--port", str(self.port)], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        deadline = time.time() + 40
        link = None
        while time.time() < deadline and link is None:
            line = self.proc.stdout.readline()
            if not line and self.proc.poll() is not None:
                raise RuntimeError("the server did not start")
            found = re.search(r"http://127\.0\.0\.1:\d+/\?k=\S+", line)
            link = found.group(0) if found else None
        assert link, "no launch link was printed"
        for _ in range(100):
            try:
                self.http.open(link, timeout=5).read()
                return
            except OSError:
                time.sleep(0.2)
        raise RuntimeError("the server did not answer")

    def call(self, method: str, path: str, body: dict | None = None) -> dict:
        request = urllib.request.Request(self.base + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                         headers={"X-Feura-Request": "1", "Content-Type": "application/json", "Origin": self.base})
        with self.http.open(request, timeout=20) as response:
            return json.loads(response.read())

    def kill(self) -> None:
        """Pull the plug: no shutdown code runs, exactly like a PC losing power."""
        self.proc.kill()                                   # SIGKILL, or TerminateProcess on Windows
        self.proc.wait(timeout=10)

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            interrupt(self.proc)
            try:
                self.proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.proc.kill()


def rows(home: Path, sql: str, params=()) -> list[sqlite3.Row]:
    db = sqlite3.connect(f"file:{home / 'feura.db'}?mode=ro", uri=True, timeout=10)
    db.row_factory = sqlite3.Row
    try:
        return db.execute(sql, params).fetchall()
    finally:
        db.close()


def wait_for(check, seconds: float, what: str):
    deadline = time.time() + seconds
    while time.time() < deadline:
        value = check()
        if value:
            return value
        time.sleep(0.4)
    raise AssertionError(f"timed out waiting for {what}")


@pytest.fixture
def world(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    script = tmp_path / "rules.json"
    script.write_text(json.dumps(RULES))
    (home / "config.toml").write_text(
        'active_provider = "mock"\n[server]\nopen_browser = false\nworker_interval = 1.0\n'
        f'[workspace]\npath = "{(tmp_path / "workspace").as_posix()}"\n'
        '[providers.mock]\ntype = "mock"\nenabled = true\nmodel = "scripted"\n'
        f'[providers.mock.options]\nscript = "{script.as_posix()}"\n[embeddings]\nenabled = false\n')
    site = Site(home, free_port())
    started: list[subprocess.Popen] = []

    def cloud_worker() -> subprocess.Popen:
        proc = subprocess.Popen([sys.executable, "-u", "-m", "feura", "worker", "--cloud", "--home", str(home)], cwd=ROOT,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env={**os.environ})
        started.append(proc)
        return proc

    try:
        yield site, home, cloud_worker
    finally:
        site.stop()
        for proc in started:
            if proc.poll() is None:
                interrupt(proc)
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()


def first_step_done(home: Path, job_id: str):
    return rows(home, "SELECT 1 FROM actions a JOIN runs r ON r.id=a.run_id WHERE r.job_id=? AND a.tool='save_document' "
                      "AND a.status='ok'", (job_id,))


def job_row(home: Path, job_id: str) -> sqlite3.Row:
    return rows(home, "SELECT * FROM jobs WHERE id=?", (job_id,))[0]


def test_cloud_continues_the_same_job_once_and_the_pc_does_not_repeat_it(world):
    site, home, cloud_worker = world
    site.start()
    task = site.call("POST", "/api/tasks", {"text": "Write the report", "execution": "fallback", "cloud_consent": True})
    job_id, cid = task["job_id"], task["conversation_id"]
    wait_for(lambda: first_step_done(home, job_id), 20, "the first step")
    site.kill()                                            # the PC disappears while the task is mid-way
    cloud_worker()
    wait_for(lambda: job_row(home, job_id)["state"] == "completed", 70, "the cloud worker to finish the job")

    job = job_row(home, job_id)
    assert job["location"] == "cloud" and job["attempts"] == 2          # same job, second attempt, in the cloud
    assert len(rows(home, "SELECT 1 FROM jobs WHERE conversation_id=?", (cid,))) == 1
    saves = rows(home, "SELECT a.status FROM actions a JOIN runs r ON r.id=a.run_id WHERE r.job_id=? AND a.tool='save_document'", (job_id,))
    assert [r["status"] for r in saves] == ["ok"]                       # the finished step was not done again
    assert len(rows(home, "SELECT 1 FROM artifact_versions")) == 1
    notices = [json.loads(r["data"]) for r in rows(home, "SELECT data FROM job_events WHERE job_id=?", (job_id,))]
    assert any(e.get("message") == "Continued in the cloud after your device disconnected." for e in notices)

    site.start()                                           # the PC reconnects
    time.sleep(4)
    detail = site.call("GET", f"/api/conversations/{cid}")
    assert detail["job"]["state"] == "completed" and detail["job"]["attempts"] == 2      # nothing was run again
    assert [m["content"] for m in detail["messages"] if m["role"] == "assistant" and m["content"]][-1] == "The report is saved."
    assert len(detail["artifacts"]) == 1 and len(detail["artifacts"][0]["versions"]) == 1


def test_device_only_task_waits_for_the_pc_and_says_so(world):
    site, home, cloud_worker = world
    site.start()
    task = site.call("POST", "/api/tasks", {"text": "Write the report"})            # default: this device only
    job_id, cid = task["job_id"], task["conversation_id"]
    wait_for(lambda: first_step_done(home, job_id), 20, "the first step")
    site.kill()
    cloud_worker()
    time.sleep(27)                                         # longer than the lease: a cloud worker could take it if allowed
    job = job_row(home, job_id)
    assert job["state"] in ("running", "queued") and job["attempts"] == 1 and job["location"] == "device"

    from feura import jobs
    from feura.db import Store
    store = Store(home / "feura.db")
    try:
        said = jobs.describe_wait(store, jobs.get(store, job_id), store.get_conversation(cid))
    finally:
        store.close()
    assert said == "Waiting for your PC. This task is set to run on this device only."

    site.start()                                           # progress was kept: the PC continues from the saved step
    wait_for(lambda: job_row(home, job_id)["state"] == "completed", 40, "the PC to finish the job")
    job = job_row(home, job_id)
    assert job["attempts"] == 2 and job["location"] == "device"
    assert len(rows(home, "SELECT 1 FROM artifact_versions")) == 1


def test_cloud_parks_a_step_that_needs_the_pc_and_the_pc_finishes_it(world):
    site, home, cloud_worker = world
    site.start()
    task = site.call("POST", "/api/tasks", {"text": "Use the terminal", "execution": "fallback", "cloud_consent": True})
    job_id, cid = task["job_id"], task["conversation_id"]
    wait_for(lambda: first_step_done(home, job_id), 20, "the first step")
    site.kill()
    cloud_worker()
    wait_for(lambda: job_row(home, job_id)["state"] == "waiting_device", 70, "the cloud worker to park the job")
    job = job_row(home, job_id)
    assert json.loads(job["needs"])["text"] == "Waiting for your PC to access the terminal on your PC."
    assert not rows(home, "SELECT 1 FROM actions WHERE tool='run_command' AND status='ok'")

    site.start()

    def finished():
        detail = site.call("GET", f"/api/conversations/{cid}")
        for pending in detail["pending_approvals"]:        # the PC asks before running a command, as always
            site.call("POST", f"/api/decisions/{pending['decision_id']}", {"decision": "approve", "seen": pending["digest"]})
        return detail["job"]["state"] == "completed" and detail
    detail = wait_for(finished, 60, "the PC to finish the parked step")
    ran = rows(home, "SELECT status FROM actions WHERE tool='run_command' AND status='ok'")
    assert len(ran) == 1                                    # the command ran exactly once, on the PC
    assert [m["content"] for m in detail["messages"] if m["role"] == "assistant" and m["content"]][-1] == "Ran it."
