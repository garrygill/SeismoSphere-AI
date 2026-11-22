"""Terminal sandboxes.

Two backends, chosen by ``sandbox.backend``:

docker      Real isolation: no network, read-only root filesystem, only the
            workspace mounted, memory/CPU/process limits, no capabilities.
restricted  Process containment without extra software: scrubbed environment
            (no secrets, private HOME/TEMP), no stdin, hard timeout, whole
            process tree killed on timeout/cancel, resource limits (Windows
            Job Object; POSIX rlimits), and a private network namespace on
            Linux when available. On Windows this is NOT a filesystem or
            network jail, which is why the permission engine asks before any
            command that is not provably read-only.

``auto`` picks docker when a daemon and the image are available, otherwise
restricted. Each backend reports what it actually isolates; the UI shows it.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from ..config import Config

try:  # POSIX only; imported here so the pre-exec hook does no imports after fork
    import resource
except ImportError:  # Windows
    resource = None  # type: ignore[assignment]

OUTPUT_CAP = 1_000_000  # bytes of command output kept in memory

_PASS_ENV = [
    "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "OS", "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "PROGRAMDATA",
    "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)", "PSMODULEPATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
    "JAVA_HOME", "GOROOT", "VIRTUAL_ENV", "CONDA_PREFIX", "NVM_HOME", "NVM_SYMLINK", "DOTNET_ROOT",
]


@dataclass
class SandboxResult:
    exit_code: int | None
    output: str
    timed_out: bool = False
    cancelled: bool = False
    duration: float = 0.0
    backend: str = ""
    error: str = ""          # the sandbox itself failed (command did not run)
    truncated: bool = False


def scrubbed_env(sandbox_home: Path, passthrough: list[str]) -> dict[str, str]:
    """Environment for sandboxed commands: an allow-list, never the parent's.

    API keys, tokens and the user's real profile directories are not inherited.
    """
    env: dict[str, str] = {}
    wanted = {name.upper() for name in _PASS_ENV} | {name.upper() for name in passthrough}
    for key, value in os.environ.items():
        if key.upper() in wanted:
            env[key] = value
    tmp = sandbox_home / "tmp"
    tmp.mkdir(parents=True, exist_ok=True)
    home = str(sandbox_home)
    env.update({
        "HOME": home, "USERPROFILE": home, "APPDATA": str(sandbox_home / "AppData" / "Roaming"),
        "LOCALAPPDATA": str(sandbox_home / "AppData" / "Local"), "TEMP": str(tmp), "TMP": str(tmp), "TMPDIR": str(tmp),
        "FEURA_SANDBOX": "1", "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1", "PYTHONDONTWRITEBYTECODE": "1",
        "PAGER": "cat", "GIT_PAGER": "cat", "GIT_TERMINAL_PROMPT": "0", "NO_COLOR": "1", "TERM": "dumb",
        # A repository's own config must not be able to launch helper programs
        # from a read-only command such as "git status".
        "GIT_CONFIG_COUNT": "1", "GIT_CONFIG_KEY_0": "core.fsmonitor", "GIT_CONFIG_VALUE_0": "false",
    })
    return env


def run_process(argv: list[str], *, cwd: str | None, env: dict[str, str], timeout: float,
                cancel: threading.Event | None, backend: str, on_kill=None,
                popen_kwargs: dict | None = None) -> SandboxResult:
    """Run a process to completion in the calling thread.

    Output (stdout+stderr) is drained by a helper thread with a size cap. On
    timeout or cancellation the whole process tree is killed.
    """
    started = time.monotonic()
    kwargs: dict = dict(cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    if os.name == "nt":
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW  # type: ignore[attr-defined]
    else:
        kwargs["start_new_session"] = True
    kwargs.update(popen_kwargs or {})
    try:
        proc = subprocess.Popen(argv, **kwargs)
    except (OSError, ValueError) as exc:
        return SandboxResult(None, "", backend=backend, error=f"could not start process: {exc}")

    chunks: list[bytes] = []
    state = {"size": 0, "truncated": False}

    def drain() -> None:
        assert proc.stdout is not None
        while True:
            data = proc.stdout.read1(65536) if hasattr(proc.stdout, "read1") else proc.stdout.read(65536)
            if not data:
                break
            if state["size"] < OUTPUT_CAP:
                chunks.append(data[: OUTPUT_CAP - state["size"]])
            else:
                state["truncated"] = True
            state["size"] += len(data)

    reader = threading.Thread(target=drain, daemon=True)
    reader.start()

    def kill_tree() -> None:
        if on_kill:
            try:
                on_kill()
            except Exception:  # noqa: BLE001
                pass
        try:
            if os.name == "nt":
                # Killing the launcher closes its Job Object handle, which
                # terminates every process in the job. taskkill covers the
                # degraded case where no job could be created.
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True, timeout=10)
                proc.kill()
            else:
                os.killpg(proc.pid, signal.SIGKILL)
        except (OSError, subprocess.SubprocessError):
            try:
                proc.kill()
            except OSError:
                pass

    timed_out = cancelled = False
    deadline = started + timeout
    while proc.poll() is None:
        if cancel is not None and cancel.is_set():
            cancelled = True
            kill_tree()
            break
        if time.monotonic() >= deadline:
            timed_out = True
            kill_tree()
            break
        time.sleep(0.03)
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        pass
    reader.join(timeout=3)
    if proc.stdout:
        try:
            proc.stdout.close()
        except OSError:
            pass
    output = b"".join(chunks).decode("utf-8", "replace")
    return SandboxResult(
        exit_code=proc.returncode, output=output, timed_out=timed_out, cancelled=cancelled,
        duration=time.monotonic() - started, backend=backend, truncated=state["truncated"] or state["size"] > OUTPUT_CAP,
    )


class Sandbox:
    name = "base"
    network_isolated = False
    filesystem_isolated = False
    shell = "sh"
    description = ""

    def __init__(self, config: Config, workspace: Path, home: Path) -> None:
        self.config = config
        self.workspace = workspace
        self.home = home
        self.sandbox_home = home / "sandbox-home"

    @property
    def isolated(self) -> bool:
        return self.network_isolated and self.filesystem_isolated

    def run_blocking(self, command: str, cwd: Path, timeout: float, cancel: threading.Event | None) -> SandboxResult:
        raise NotImplementedError

    async def run(self, command: str, cwd: Path, timeout: float, cancel: threading.Event | None = None) -> SandboxResult:
        own_cancel = cancel or threading.Event()
        try:
            return await asyncio.to_thread(self.run_blocking, command, cwd, timeout, own_cancel)
        except asyncio.CancelledError:
            own_cancel.set()  # make the worker thread kill the process tree
            raise

    def info(self) -> dict:
        return {
            "backend": self.name, "shell": self.shell, "network_isolated": self.network_isolated,
            "filesystem_isolated": self.filesystem_isolated, "description": self.description,
        }


def _detect_shell(config: Config) -> str:
    choice = config.sandbox.shell
    if choice != "auto":
        return choice
    return "powershell" if os.name == "nt" else "sh"


def shell_argv(shell: str, command: str) -> list[str]:
    if shell == "powershell":
        exe = shutil.which("powershell.exe") or shutil.which("pwsh") or "powershell.exe"
        wrapped = (
            "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; "
            "& { " + command + " }; "
            "if ($LASTEXITCODE -ne $null) { exit $LASTEXITCODE } elseif (-not $?) { exit 1 }"
        )
        return [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", wrapped]
    if shell == "cmd":
        return [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/s", "/c", command]
    return ["/bin/sh", "-c", command]


class RestrictedSandbox(Sandbox):
    name = "restricted"

    def __init__(self, config: Config, workspace: Path, home: Path) -> None:
        super().__init__(config, workspace, home)
        self.shell = _detect_shell(config)
        self._netns = False
        if sys.platform.startswith("linux") and shutil.which("unshare"):
            flags = ["-n"] if os.geteuid() == 0 else ["-rn"]
            try:
                ok = subprocess.run(["unshare", *flags, "true"], capture_output=True, timeout=5).returncode == 0
            except (OSError, subprocess.SubprocessError):
                ok = False
            if ok:
                self._netns = True
                self._unshare = ["unshare", *flags]
        self.network_isolated = self._netns
        if os.name == "nt":
            self.description = ("Windows Job Object: memory/process limits, tree kill on timeout or cancel, "
                                "scrubbed environment and private profile. Not a filesystem or network jail; "
                                "commands that are not provably read-only need your approval.")
        else:
            net = "private network namespace (no network)" if self._netns else "network NOT isolated"
            self.description = (f"Process group with CPU/file-size limits, tree kill on timeout or cancel, scrubbed "
                                f"environment and private HOME; {net}. Filesystem is not jailed; commands that are "
                                f"not provably read-only need your approval.")

    def run_blocking(self, command, cwd, timeout, cancel):
        env = scrubbed_env(self.sandbox_home, self.config.sandbox.env_passthrough)
        argv = shell_argv(self.shell, command)
        if os.name == "nt":
            import json
            env["FEURA_SANDBOX_SPEC"] = json.dumps({
                "argv": argv, "cwd": str(cwd), "memory_mb": self.config.sandbox.memory_mb,
                "max_processes": self.config.sandbox.max_processes,
                "allow_degraded": self.config.sandbox.allow_degraded,
            })
            # Run the launcher by file path in isolated mode: it needs only the
            # standard library and must not import anything from the workspace.
            launcher = [sys.executable, "-I", str(Path(__file__).with_name("winlaunch.py"))]
            result = run_process(launcher, cwd=str(cwd), env=env, timeout=timeout, cancel=cancel, backend=self.name)
            if result.exit_code == 97 and "FEURA_SANDBOX_ERROR" in result.output:
                result.error = result.output.strip()
            return result
        popen_kwargs = {"preexec_fn": _posix_limits(timeout)}
        if self._netns:
            argv = [*self._unshare, *argv]
        return run_process(argv, cwd=str(cwd), env=env, timeout=timeout, cancel=cancel, backend=self.name,
                           popen_kwargs=popen_kwargs)


def _posix_limits(timeout: float):
    def apply() -> None:  # runs in the child between fork and exec
        cpu = int(max(60, timeout * 4))
        for limit, value in ((resource.RLIMIT_CPU, cpu), (resource.RLIMIT_CORE, 0),
                             (resource.RLIMIT_FSIZE, 2 * 1024 ** 3)):
            try:
                soft, hard = resource.getrlimit(limit)
                if hard != resource.RLIM_INFINITY:
                    value = min(value, hard)
                resource.setrlimit(limit, (value, hard))
            except (ValueError, OSError):
                pass
    return apply


def build_sandbox(config: Config, workspace: Path, home: Path) -> Sandbox:
    from .docker import DockerSandbox, docker_available

    choice = config.sandbox.backend
    if choice in ("auto", "docker"):
        ok, detail = docker_available(config.sandbox.docker_image)
        if ok:
            return DockerSandbox(config, workspace, home)
        if choice == "docker":
            return UnavailableSandbox(config, workspace, home, f"Docker sandbox requested but unavailable: {detail}")
    return RestrictedSandbox(config, workspace, home)


class UnavailableSandbox(Sandbox):
    """Fails closed: the configured sandbox cannot be used, so nothing runs."""

    name = "unavailable"

    def __init__(self, config, workspace, home, reason: str) -> None:
        super().__init__(config, workspace, home)
        self.shell = "sh"
        self.description = reason

    def run_blocking(self, command, cwd, timeout, cancel):
        return SandboxResult(None, "", backend=self.name, error=self.description)
