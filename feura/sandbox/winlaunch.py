"""Windows sandbox launcher (run as a script: ``python -I winlaunch.py``).

It puts *itself* into a new Job Object and then starts the requested command,
so every descendant is in the job from its first instruction (no race). The
job enforces a memory cap and a process-count cap and is configured with
KILL_ON_JOB_CLOSE: when this launcher exits or is killed (timeout / cancel),
Windows terminates the entire process tree.

If the job cannot be created the launcher refuses to run the command (exit
code 97) unless ``allow_degraded`` is set in the config.
"""

from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys

EXIT_SANDBOX_FAILED = 97

JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 0x0008
JOB_OBJECT_LIMIT_JOB_MEMORY = 0x0200
JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x0400
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
JobObjectBasicUIRestrictions = 4
JobObjectExtendedLimitInformation = 9
# No desktop switching, display changes, logoff/shutdown, global atoms,
# foreign USER handles, clipboard access or system parameter changes.
UI_RESTRICTIONS = 0x0040 | 0x0010 | 0x0080 | 0x0020 | 0x0001 | 0x0002 | 0x0004 | 0x0008


# Fixed-width field types so the layout is identical wherever this file is
# imported (the tests check the documented 64-bit sizes: 64 / 48 / 144 bytes).
DWORD = ctypes.c_uint32
HANDLE = ctypes.c_void_p


class BasicLimitInformation(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", DWORD),
        ("SchedulingClass", DWORD),
    ]


class IoCounters(ctypes.Structure):
    _fields_ = [(name, ctypes.c_uint64) for name in (
        "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
        "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class ExtendedLimitInformation(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", BasicLimitInformation),
        ("IoInfo", IoCounters),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


class UiRestrictions(ctypes.Structure):
    _fields_ = [("UIRestrictionsClass", DWORD)]


def build_limits(memory_mb: int, max_processes: int) -> ExtendedLimitInformation:
    info = ExtendedLimitInformation()
    flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
    if max_processes > 0:
        flags |= JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        info.BasicLimitInformation.ActiveProcessLimit = max_processes
    if memory_mb > 0:
        flags |= JOB_OBJECT_LIMIT_JOB_MEMORY
        info.JobMemoryLimit = memory_mb * 1024 * 1024
    info.BasicLimitInformation.LimitFlags = flags
    return info


def _last_error() -> int:
    return getattr(ctypes, "get_last_error", lambda: 0)()


def create_job(memory_mb: int, max_processes: int, kernel32=None):
    if kernel32 is None:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    kernel32.CreateJobObjectW.restype = HANDLE
    kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p]
    kernel32.SetInformationJobObject.restype = ctypes.c_int
    kernel32.SetInformationJobObject.argtypes = [HANDLE, ctypes.c_int, ctypes.c_void_p, DWORD]
    kernel32.AssignProcessToJobObject.restype = ctypes.c_int
    kernel32.AssignProcessToJobObject.argtypes = [HANDLE, HANDLE]
    kernel32.GetCurrentProcess.restype = HANDLE
    kernel32.CloseHandle.restype = ctypes.c_int
    kernel32.CloseHandle.argtypes = [HANDLE]

    def new_job(ui_restrictions: bool):
        job = kernel32.CreateJobObjectW(None, None)
        if not job:
            raise OSError(_last_error(), "CreateJobObjectW failed")
        info = build_limits(memory_mb, max_processes)
        if not kernel32.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ctypes.byref(info), ctypes.sizeof(info)):
            raise OSError(_last_error(), "SetInformationJobObject(limits) failed")
        if ui_restrictions:
            ui = UiRestrictions(UI_RESTRICTIONS)
            # UI restrictions are best effort: some hosts (services) refuse them.
            kernel32.SetInformationJobObject(job, JobObjectBasicUIRestrictions, ctypes.byref(ui), ctypes.sizeof(ui))
        return job

    job = new_job(True)
    if kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):
        return job  # keep the handle open for the lifetime of this process
    kernel32.CloseHandle(job)
    # This process may already be in a job: a venv's python.exe and the py
    # launcher both start the real interpreter inside one. Windows nests a
    # second job only if that job has no UI restrictions, so retry without
    # them. The limits and the tree kill, which are the containment, stay.
    job = new_job(False)
    if not kernel32.AssignProcessToJobObject(job, kernel32.GetCurrentProcess()):
        raise OSError(_last_error(), "AssignProcessToJobObject failed")
    return job


def main() -> int:
    raw = os.environ.pop("FEURA_SANDBOX_SPEC", "")
    if not raw:
        print("FEURA_SANDBOX_ERROR: no sandbox specification", file=sys.stderr)
        return EXIT_SANDBOX_FAILED
    spec = json.loads(raw)
    job = None
    try:
        job = create_job(int(spec.get("memory_mb", 0)), int(spec.get("max_processes", 0)))
    except Exception as exc:  # noqa: BLE001 - any failure means no containment
        if not spec.get("allow_degraded"):
            print(f"FEURA_SANDBOX_ERROR: could not create the Windows Job Object sandbox ({exc}). "
                  f"The command was NOT run. Set sandbox.allow_degraded = true to run without it.", file=sys.stderr)
            return EXIT_SANDBOX_FAILED
        print(f"[feura] warning: running without Job Object containment ({exc})", file=sys.stderr)
    sys.stderr.flush()
    try:
        proc = subprocess.Popen(spec["argv"], cwd=spec.get("cwd") or None, stdin=subprocess.DEVNULL)
    except OSError as exc:
        print(f"FEURA_SANDBOX_ERROR: could not start the shell: {exc}", file=sys.stderr)
        return EXIT_SANDBOX_FAILED
    code = proc.wait()
    del job
    return code


if __name__ == "__main__":
    sys.exit(main())
