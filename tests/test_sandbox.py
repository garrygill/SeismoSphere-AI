"""Terminal sandbox behaviour (POSIX paths run here; Windows paths by inspection)."""

import os
import shutil
import threading
import time

import pytest

from conftest import run
from feura.config import Config
from feura.redact import Redactor
from feura.sandbox import RestrictedSandbox, UnavailableSandbox, build_sandbox, scrubbed_env, shell_argv
from feura.sandbox.docker import DockerSandbox

posix = pytest.mark.skipif(os.name == "nt", reason="POSIX-only assertions")


@pytest.fixture
def sandbox(tmp_path):
    ws = tmp_path / "ws"
    ws.mkdir()
    return RestrictedSandbox(Config(), ws, tmp_path / "home")


@posix
def test_environment_is_scrubbed(sandbox, monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-should-not-leak-000000000000")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "also-secret")
    result = run(sandbox.run("env", sandbox.workspace, 20))
    assert result.exit_code == 0
    assert "should-not-leak" not in result.output and "also-secret" not in result.output
    assert "FEURA_SANDBOX=1" in result.output and f"HOME={sandbox.sandbox_home}" in result.output


@posix
def test_timeout_kills_background_children(sandbox):
    started = time.monotonic()
    result = run(sandbox.run("sleep 60 & sleep 60", sandbox.workspace, 1))
    assert result.timed_out and time.monotonic() - started < 12


@posix
def test_cancel_event_stops_the_command(sandbox):
    cancel = threading.Event()
    threading.Timer(0.4, cancel.set).start()
    result = run(sandbox.run("sleep 60", sandbox.workspace, 30, cancel))
    assert result.cancelled and result.duration < 10


@posix
def test_output_is_capped_and_exit_code_reported(sandbox):
    result = run(sandbox.run("head -c 3000000 /dev/zero | tr '\\0' 'a'; exit 3", sandbox.workspace, 30))
    assert result.exit_code == 3 and result.truncated and len(result.output) <= 1_000_000


@posix
def test_network_namespace_blocks_network_when_available(sandbox):
    if not sandbox.network_isolated:
        pytest.skip("unshare network namespaces not available on this host")
    result = run(sandbox.run("python3 -c \"import socket; socket.create_connection(('1.1.1.1', 53), 3)\"", sandbox.workspace, 20))
    assert result.exit_code != 0 and ("unreachable" in result.output.lower() or "error" in result.output.lower())


def test_scrubbed_env_allow_list(tmp_path, monkeypatch):
    monkeypatch.setenv("MY_TOKEN", "t0ken-value")
    monkeypatch.setenv("JAVA_HOME", "/opt/java")
    env = scrubbed_env(tmp_path / "sb", ["CUSTOM_OK"])
    assert "MY_TOKEN" not in env and env["JAVA_HOME"] == "/opt/java"
    assert env["GIT_CONFIG_KEY_0"] == "core.fsmonitor" and env["GIT_TERMINAL_PROMPT"] == "0"


def test_shell_wrappers():
    argv = shell_argv("powershell", "Get-ChildItem")
    assert argv[1:5] == ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]
    assert "& { Get-ChildItem }" in argv[5] and "exit $LASTEXITCODE" in argv[5]
    assert shell_argv("sh", "ls") == ["/bin/sh", "-c", "ls"]
    assert shell_argv("cmd", "dir")[1:4] == ["/d", "/s", "/c"]


def test_docker_command_is_locked_down(tmp_path):
    ws = tmp_path / "ws"
    (ws / "sub").mkdir(parents=True)
    sandbox = DockerSandbox(Config(), ws, tmp_path / "home")
    argv = sandbox.build_argv("pytest -q", ws / "sub", "feura-test")
    joined = " ".join(argv)
    for flag in ("--network none", "--read-only", "--cap-drop ALL", "--security-opt no-new-privileges",
                 "--pull never", "--pids-limit", "--memory 2048m", f"{ws}:/workspace", "-w /workspace/sub"):
        assert flag in joined, flag
    assert argv[-3:] == ["sh", "-c", "pytest -q"]
    assert sandbox.network_isolated and sandbox.filesystem_isolated and sandbox.isolated


def test_requested_docker_fails_closed_when_unavailable(tmp_path, monkeypatch):
    monkeypatch.setattr(shutil, "which", lambda name: None)
    config = Config.model_validate({"sandbox": {"backend": "docker"}})
    sandbox = build_sandbox(config, tmp_path, tmp_path / "home")
    assert isinstance(sandbox, UnavailableSandbox)
    result = run(sandbox.run("echo hi", tmp_path, 5))
    assert result.exit_code is None and "unavailable" in result.error
    auto = build_sandbox(Config(), tmp_path, tmp_path / "home")
    assert auto.name == "restricted"


def test_redactor_levels():
    r = Redactor()
    r.add_secret("my-configured-key-123")
    text = ("key my-configured-key-123 and ghp_abcdefghijklmnopqrstuvwxyz0123456789 and "
            "Authorization: Bearer abcdefghijklmnopqrstuvwxyz and https://user:hunter2@host/x and password = hunter2")
    logged = r.redact(text)
    assert "my-configured-key-123" not in logged and "ghp_" not in logged and "abcdefghijklmnopqrstuvwxyz" not in logged
    assert "hunter2" not in logged
    for_model = r.redact("password = hunter2\napi_key: sk-abcdefghijklmnopqrstuvwxyz", heuristics=False)
    assert "password = hunter2" in for_model and "sk-abc" not in for_model
    assert r.redact_obj({"path": "a", "api_key": "abc", "nested": [{"token": "zzz"}]}) == {
        "path": "a", "api_key": "[REDACTED]", "nested": [{"token": "[REDACTED]"}]}


def test_windows_job_structures_have_the_documented_layout():
    import ctypes
    from feura.sandbox import winlaunch as w
    if ctypes.sizeof(ctypes.c_void_p) != 8:
        pytest.skip("layout check is for 64-bit")
    assert ctypes.sizeof(w.BasicLimitInformation) == 64
    assert ctypes.sizeof(w.IoCounters) == 48
    assert ctypes.sizeof(w.ExtendedLimitInformation) == 144
    info = w.build_limits(2048, 128)
    flags = info.BasicLimitInformation.LimitFlags
    assert flags & w.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and flags & w.JOB_OBJECT_LIMIT_JOB_MEMORY
    assert flags & w.JOB_OBJECT_LIMIT_ACTIVE_PROCESS and info.BasicLimitInformation.ActiveProcessLimit == 128
    assert info.JobMemoryLimit == 2048 * 1024 * 1024


class FakeKernel32:
    """Stands in for kernel32 with the nesting rule that matters to the launcher:
    a process that is already in a job cannot join a job that has UI restrictions."""

    def __init__(self, already_in_a_job: bool, nesting: bool = True) -> None:
        self.already_in_a_job, self.nesting = already_in_a_job, nesting
        self.jobs: dict[int, dict] = {}
        self.assigned: int | None = None

        def CreateJobObjectW(attributes, name):
            handle = 100 + len(self.jobs)
            self.jobs[handle] = {"limits": None, "ui": False, "closed": False}
            return handle

        def SetInformationJobObject(job, info_class, info, size):
            from feura.sandbox import winlaunch as w
            if info_class == w.JobObjectExtendedLimitInformation:
                assert size == 144
                self.jobs[job]["limits"] = info._obj.BasicLimitInformation.LimitFlags
            elif info_class == w.JobObjectBasicUIRestrictions:
                self.jobs[job]["ui"] = True
            return 1

        def AssignProcessToJobObject(job, process):
            if self.already_in_a_job and (self.jobs[job]["ui"] or not self.nesting):
                return 0
            self.assigned = job
            return 1

        def CloseHandle(handle):
            self.jobs[handle]["closed"] = True
            return 1

        self.CreateJobObjectW, self.SetInformationJobObject = CreateJobObjectW, SetInformationJobObject
        self.AssignProcessToJobObject, self.CloseHandle = AssignProcessToJobObject, CloseHandle
        self.GetCurrentProcess = lambda: -1


def test_windows_job_is_created_with_ui_restrictions_when_the_process_is_in_no_job():
    from feura.sandbox import winlaunch as w
    k = FakeKernel32(already_in_a_job=False)
    job = w.create_job(2048, 128, kernel32=k)
    assert k.assigned == job and k.jobs[job]["ui"] and len(k.jobs) == 1
    assert k.jobs[job]["limits"] & w.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE


def test_windows_job_is_nested_without_ui_restrictions_when_started_from_a_venv():
    """A venv's python.exe starts the interpreter inside a job of its own, so
    the launcher is already in one. It must still end up contained."""
    from feura.sandbox import winlaunch as w
    k = FakeKernel32(already_in_a_job=True)
    job = w.create_job(2048, 128, kernel32=k)
    assert k.assigned == job and not k.jobs[job]["ui"]
    limits = k.jobs[job]["limits"]
    assert limits & w.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and limits & w.JOB_OBJECT_LIMIT_JOB_MEMORY
    assert limits & w.JOB_OBJECT_LIMIT_ACTIVE_PROCESS
    refused = [h for h in k.jobs if h != job]
    assert len(refused) == 1 and k.jobs[refused[0]]["closed"]      # the unusable job is not leaked


def test_windows_job_failure_is_still_an_error_when_nesting_is_impossible():
    from feura.sandbox import winlaunch as w
    k = FakeKernel32(already_in_a_job=True, nesting=False)
    with pytest.raises(OSError, match="AssignProcessToJobObject"):
        w.create_job(2048, 128, kernel32=k)
    assert k.assigned is None


@posix
def test_windows_launcher_fails_closed_without_a_job_object(tmp_path):
    """Off Windows the Job Object cannot be created, which exercises the
    launcher's failure path: refuse to run unless degraded mode is allowed."""
    import json
    import subprocess
    import sys
    from pathlib import Path
    import feura.sandbox.winlaunch as w

    launcher = [sys.executable, "-I", str(Path(w.__file__))]
    spec = {"argv": ["/bin/sh", "-c", "echo ran; exit 5"], "cwd": str(tmp_path), "memory_mb": 64, "max_processes": 8}
    refused = subprocess.run(launcher, env={"FEURA_SANDBOX_SPEC": json.dumps(spec), "PATH": os.environ["PATH"]},
                             capture_output=True, text=True, timeout=30)
    assert refused.returncode == w.EXIT_SANDBOX_FAILED and "FEURA_SANDBOX_ERROR" in refused.stderr
    assert "ran" not in refused.stdout and "NOT run" in refused.stderr
    spec["allow_degraded"] = True
    degraded = subprocess.run(launcher, env={"FEURA_SANDBOX_SPEC": json.dumps(spec), "PATH": os.environ["PATH"]},
                              capture_output=True, text=True, timeout=30)
    assert degraded.returncode == 5 and "ran" in degraded.stdout and "without Job Object" in degraded.stderr
