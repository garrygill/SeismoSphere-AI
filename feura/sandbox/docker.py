"""Docker sandbox: the strong-isolation backend (Docker Desktop on Windows)."""

from __future__ import annotations

import os
import shutil
import subprocess
import uuid
from pathlib import Path

from . import Sandbox, SandboxResult, run_process


def docker_available(image: str) -> tuple[bool, str]:
    exe = shutil.which("docker")
    if not exe:
        return False, "docker command not found"
    try:
        probe = subprocess.run([exe, "version", "--format", "{{.Server.Version}}"], capture_output=True, text=True, timeout=8)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"docker did not respond: {exc}"
    if probe.returncode != 0:
        return False, "docker daemon is not running"
    try:
        inspect = subprocess.run([exe, "image", "inspect", image], capture_output=True, timeout=8)
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"docker did not respond: {exc}"
    if inspect.returncode != 0:
        return False, f"image '{image}' is not present locally (run: docker pull {image})"
    return True, f"docker {probe.stdout.strip()}"


class DockerSandbox(Sandbox):
    name = "docker"
    filesystem_isolated = True
    shell = "sh"

    def __init__(self, config, workspace: Path, home: Path) -> None:
        super().__init__(config, workspace, home)
        self.network_isolated = not config.sandbox.docker_network
        net = "no network" if self.network_isolated else "network ENABLED by config"
        self.description = (f"Docker container ({config.sandbox.docker_image}): {net}, read-only root filesystem, "
                            f"only the workspace mounted, {config.sandbox.memory_mb} MB memory cap, no capabilities.")

    def build_argv(self, command: str, cwd: Path, container: str) -> list[str]:
        cfg = self.config.sandbox
        try:
            rel = cwd.resolve().relative_to(self.workspace.resolve()).as_posix()
        except ValueError:
            rel = "."
        workdir = "/workspace" if rel in (".", "") else f"/workspace/{rel}"
        argv = [
            shutil.which("docker") or "docker", "run", "--rm", "--pull", "never", "--name", container,
            "--network", "bridge" if cfg.docker_network else "none",
            "--read-only", "--tmpfs", "/tmp:rw,exec,size=512m", "--tmpfs", "/home/sandbox:rw,size=256m",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
            "--pids-limit", str(cfg.max_processes), "--memory", f"{cfg.memory_mb}m", "--cpus", str(cfg.cpus),
            "-e", "HOME=/home/sandbox", "-e", "FEURA_SANDBOX=1", "-e", "PAGER=cat", "-e", "GIT_PAGER=cat",
            "-e", "PYTHONDONTWRITEBYTECODE=1",
            "-v", f"{self.workspace}:/workspace", "-w", workdir,
        ]
        if os.name != "nt" and hasattr(os, "getuid"):
            argv += ["--user", f"{os.getuid()}:{os.getgid()}"]
        argv += [cfg.docker_image, "sh", "-c", command]
        return argv

    def run_blocking(self, command, cwd, timeout, cancel) -> SandboxResult:
        container = "feura-" + uuid.uuid4().hex[:12]
        argv = self.build_argv(command, cwd, container)
        docker = argv[0]

        def kill_container() -> None:
            subprocess.run([docker, "kill", container], capture_output=True, timeout=15)

        env = {k: v for k, v in os.environ.items() if k.upper() in {"PATH", "SYSTEMROOT", "PROGRAMFILES", "PROGRAMDATA",
               "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "DOCKER_HOST", "DOCKER_CONTEXT", "TEMP", "TMP"}}
        result = run_process(argv, cwd=None, env=env, timeout=timeout, cancel=cancel, backend=self.name, on_kill=kill_container)
        if result.exit_code == 125:  # docker itself failed (bad image, daemon gone)
            result.error = "docker could not start the container: " + result.output.strip()[:500]
        return result
