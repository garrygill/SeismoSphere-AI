"""Permission engine: decides allow / ask / deny for every tool call.

This is ordinary application code that runs *before* a tool executes. Nothing
the model writes (arguments, text, files) can change a decision: decisions are
computed from resolved paths, a conservative command classifier and static
configuration, and an "ask" can only be satisfied by the user through the
approval endpoint.

Policy summary (default mode):
  allow  - reads inside the workspace, checkpointed edits inside the workspace,
           allow-listed read-only terminal commands, web search;
  ask    - anything outside the workspace, sensitive files, deletes,
           overwriting moves, every other terminal command (installs, network,
           publishing, system changes, arbitrary programs), unknown URLs;
  deny   - feura's own data directory and control API, catastrophic commands,
           and everything that writes or executes when mode = "readonly".
"""

from __future__ import annotations

import fnmatch
import os
import re
import shlex
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath
from typing import Literal

from .config import Config

Action = Literal["allow", "ask", "deny"]


@dataclass
class Decision:
    action: Action
    reason: str
    risk: str = "read"
    # Stable key under which the *user* may remember an approval for the
    # current conversation. None = must be approved every time.
    grant_key: str | None = None
    details: list[str] = field(default_factory=list)

    @staticmethod
    def allow(reason: str, risk: str = "read") -> "Decision":
        return Decision("allow", reason, risk)

    @staticmethod
    def ask(reason: str, risk: str, grant_key: str | None = None, details: list[str] | None = None) -> "Decision":
        return Decision("ask", reason, risk, grant_key, details or [])

    @staticmethod
    def deny(reason: str, risk: str = "blocked") -> "Decision":
        return Decision("deny", reason, risk)


@dataclass
class PathInfo:
    raw: str
    path: Path
    inside: bool = False
    protected: bool = False
    sensitive: bool = False
    repo_internal: bool = False
    error: str = ""


SENSITIVE_PATTERNS = [
    ".env", ".env.*", "*.pem", "*.key", "*.pfx", "*.p12", "*.kdbx", "id_rsa*", "id_dsa*", "id_ecdsa*",
    "id_ed25519*", ".netrc", "_netrc", ".npmrc", ".pypirc", ".git-credentials", "credentials", "credentials.*",
    "secrets.*", "*.keystore", "wallet.dat",
]
SENSITIVE_DIRS = {".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker"}


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


class PermissionEngine:
    def __init__(self, config: Config, workspace: Path, home: Path, *, platform: str | None = None) -> None:
        self.config = config
        self.platform = platform or os.name            # "nt" or "posix"
        self.workspace = Path(os.path.realpath(workspace))
        self.home = Path(os.path.realpath(home))
        # Both spellings of the data folder, for matching command text. On Windows
        # a packaged parent app can redirect %LOCALAPPDATA%, so realpath differs
        # from the path a user (or the model) would type.
        self._home_spellings = {
            s for s in (str(Path(os.path.abspath(home))), str(self.home))
            if s
        }
        self.app_dir = Path(os.path.realpath(Path(__file__).parent))
        self.readonly = config.permissions.mode == "readonly"
        self.control_port = config.server.port

    # ------------------------------------------------------------------ paths

    def resolve(self, raw: str, base: Path | None = None) -> PathInfo:
        """Resolve a model-supplied path and classify where it points.

        Symlinks and ``..`` are resolved before the containment test, so a link
        inside the workspace that points elsewhere counts as outside.
        """
        info = PathInfo(raw=raw, path=self.workspace)
        if not isinstance(raw, str) or not raw.strip():
            info.error = "empty path"
            return info
        if "\x00" in raw:
            info.error = "path contains a NUL byte"
            return info
        text = raw.strip()
        if self.platform == "nt":
            if text.startswith(("\\\\?\\", "\\\\.\\", "//?/", "//./")):
                info.error = "device and extended-length paths are not allowed"
                return info
            # "C:\\dir\\file.txt:stream" would address an alternate data stream.
            drive = PureWindowsPath(text).drive
            if ":" in text[len(drive):]:
                info.error = "':' is not allowed in a path (alternate data stream?)"
                return info
        expanded = os.path.expanduser(text)
        candidate = Path(expanded)
        if not candidate.is_absolute():
            candidate = (base or self.workspace) / candidate
        resolved = Path(os.path.realpath(candidate))
        info.path = resolved
        info.inside = _is_within(resolved, self.workspace)
        # feura's home is protected. The default workspace lives inside it, and
        # only that subtree is open; a workspace that *contains* the home
        # directory does not unlock it.
        workspace_in_home = _is_within(self.workspace, self.home)
        info.protected = _is_within(resolved, self.home) and not (workspace_in_home and info.inside)
        parts_lower = [p.lower() for p in resolved.parts]
        name = resolved.name.lower()
        info.sensitive = any(fnmatch.fnmatch(name, pat) for pat in SENSITIVE_PATTERNS) or any(
            d in parts_lower for d in SENSITIVE_DIRS)
        info.repo_internal = ".git" in parts_lower
        return info

    def check_read(self, raw: str, *, what: str = "read") -> tuple[Decision, PathInfo]:
        info = self.resolve(raw)
        if info.error:
            return Decision.deny(f"invalid path: {info.error}"), info
        if info.protected:
            return Decision.deny("feura's own data directory is off limits to tools"), info
        if not info.inside:
            return Decision.ask(f"{what} outside the workspace: {info.path}", "outside_workspace",
                                grant_key=f"read_outside:{info.path.parent}"), info
        if info.sensitive:
            return Decision.ask(f"{what} a file that usually holds secrets: {info.path.name}", "sensitive"), info
        return Decision.allow("read inside the workspace"), info

    def check_write(self, raw: str, *, what: str = "write") -> tuple[Decision, PathInfo]:
        info = self.resolve(raw)
        if info.error:
            return Decision.deny(f"invalid path: {info.error}"), info
        if info.protected:
            return Decision.deny("feura's own data directory is off limits to tools"), info
        if _is_within(info.path, self.app_dir):
            return Decision.deny("feura's own program files cannot be modified by tools"), info
        if self.readonly:
            return Decision.deny("permissions.mode is 'readonly': nothing may be modified"), info
        if not info.inside:
            return Decision.ask(f"{what} outside the workspace: {info.path}", "outside_workspace"), info
        if info.path == self.workspace:
            return Decision.deny("the workspace root itself cannot be replaced"), info
        if info.sensitive:
            return Decision.ask(f"{what} a file that usually holds secrets: {info.path.name}", "sensitive"), info
        if info.repo_internal:
            return Decision.ask(f"{what} inside the repository's .git directory", "write"), info
        return Decision.allow("checkpointed change inside the workspace", "write"), info

    def check_delete(self, raw: str) -> tuple[Decision, PathInfo]:
        info = self.resolve(raw)
        if info.error:
            return Decision.deny(f"invalid path: {info.error}"), info
        if info.protected:
            return Decision.deny("feura's own data directory is off limits to tools"), info
        if _is_within(info.path, self.app_dir):
            return Decision.deny("feura's own program files cannot be modified by tools"), info
        if self.readonly:
            return Decision.deny("permissions.mode is 'readonly': nothing may be deleted"), info
        if info.path == self.workspace or _is_within(self.workspace, info.path) or _is_within(self.home, info.path):
            return Decision.deny("refusing to delete the workspace root, a parent of it, or feura's data"), info
        where = "" if info.inside else " (outside the workspace)"
        return Decision.ask(f"delete {info.path}{where}", "destructive"), info

    # --------------------------------------------------------------- terminal

    def check_command(self, command: str, cwd: PathInfo, *, sandbox_isolated: bool, shell: str) -> Decision:
        if not command or not command.strip():
            return Decision.deny("empty command")
        if cwd.error or cwd.protected:
            return Decision.deny("working directory is not allowed")
        if self.readonly:
            verdict = classify_command(command, shell=shell, workspace=self.workspace, cwd=cwd.path,
                                       extra_readonly=self.config.permissions.extra_readonly_commands)
            if verdict.readonly and cwd.inside and not self._touches_control_plane(command):
                return Decision.allow("allow-listed read-only command", "read")
            return Decision.deny("permissions.mode is 'readonly': only read-only commands may run")
        blocked = hard_block_reason(command)
        if blocked:
            return Decision.deny(f"blocked command: {blocked}", "destructive")
        if self._touches_control_plane(command):
            return Decision.deny("commands may not address feura's own control API or data directory")
        verdict = classify_command(command, shell=shell, workspace=self.workspace, cwd=cwd.path,
                                   extra_readonly=self.config.permissions.extra_readonly_commands)
        grant = "cmd:" + " ".join(command.split())
        if not cwd.inside:
            return Decision.ask(f"run a command outside the workspace (in {cwd.path})", "outside_workspace",
                                details=verdict.reasons)
        policy = self.config.permissions.terminal_auto_allow
        if verdict.readonly and policy != "never":
            return Decision.allow("allow-listed read-only command", "read")
        if policy == "sandboxed" and sandbox_isolated and verdict.risk == "execute":
            return Decision.allow("unclassified command inside an isolated sandbox", "execute")
        label = {
            "destructive": "run a command that can delete or overwrite data",
            "install": "install software",
            "publish": "publish, push or message outside this machine",
            "network": "run a command that uses the network",
            "system": "change system or account settings",
            "outside_workspace": "run a command that reaches outside the workspace",
            "write": "run a command that writes files",
            "execute": "run a program",
        }.get(verdict.risk, "run a command")
        remember = None if verdict.risk in {"destructive", "publish", "system"} else grant
        return Decision.ask(label, verdict.risk, grant_key=remember, details=verdict.reasons)

    def _touches_control_plane(self, command: str) -> bool:
        lowered = command.lower().replace("\\", "/")
        for spelling in self._home_spellings:
            if spelling.lower().replace("\\", "/") in lowered:
                return True
        port = str(self.control_port)
        return bool(re.search(rf"(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):{port}\b", lowered))

    # -------------------------------------------------------------------- web

    def check_fetch(self, url: str, *, seen: bool) -> Decision:
        if not self.config.web.enabled:
            return Decision.deny("web access is disabled in config")
        policy = self.config.permissions.web_fetch
        if policy == "allow" or (policy == "provenance" and seen):
            return Decision.allow("read-only fetch of a known URL", "network")
        host = re.sub(r"^[a-z]+://", "", url).split("/")[0]
        reason = ("fetch a URL that did not come from you or from search results"
                  if policy == "provenance" else "fetch a web page")
        return Decision.ask(f"{reason}: {url[:200]}", "network", grant_key=f"fetch_host:{host.lower()}")


# ----------------------------------------------------------------------------
# Terminal command classification
# ----------------------------------------------------------------------------

@dataclass
class CommandVerdict:
    readonly: bool
    risk: str
    reasons: list[str]


# program -> None (any arguments) | set of allowed first arguments
_READONLY_ANY = {
    "ls", "dir", "pwd", "cat", "type", "head", "tail", "wc", "echo", "date", "tree", "sort", "uniq", "cut",
    "nl", "file", "stat", "du", "basename", "dirname", "true", "which", "where", "whoami", "hostname",
    "grep", "egrep", "fgrep", "rg", "findstr", "find", "more", "cd", "chdir", "ver", "uname",
    # PowerShell read-only cmdlets and their common aliases
    "get-childitem", "gci", "get-content", "gc", "get-location", "gl", "select-string", "sls", "get-item",
    "gi", "test-path", "measure-object", "select-object", "sort-object", "get-date", "get-command",
    "resolve-path", "format-table", "format-list", "out-string", "get-filehash", "write-output",
    "set-location", "sl",
}
_READONLY_SUB = {
    "git": {"status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "describe", "shortlog",
            "ls-tree", "cat-file", "branch", "tag", "remote", "stash"},
    "pip": {"list", "show", "freeze", "check", "--version", "-V"},
    "pip3": {"list", "show", "freeze", "check", "--version", "-V"},
    "npm": {"ls", "list", "--version", "-v"},
    "docker": {"--version", "version", "ps", "images"},
    "ollama": {"list", "ps", "--version", "-v"},
    "go": {"version"},
    "cargo": {"--version", "-V"},
    "dotnet": {"--version", "--info", "--list-sdks"},
}
_VERSION_ONLY = {"python", "python3", "py", "node", "java", "javac", "rustc", "gcc", "clang", "make", "cmake",
                 "pwsh", "powershell", "uv", "pytest", "ruby", "php", "yarn", "pnpm", "bun", "deno", "tsc"}
_VERSION_FLAGS = {"--version", "-version", "-v", "-V", "version"}
# Arguments that turn an otherwise read-only program into one that writes
# files or runs other programs. Matched exactly, or as "--flag=value".
_FORBIDDEN_ARGS = {
    "find": ("-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprintf", "-fls", "-fprint0"),
    "git": ("--output", "--ext-diff", "--exec-path", "--git-dir", "--work-tree", "--upload-pack", "--textconv",
            "-D", "-d", "-m", "-M", "--delete", "--force", "-f", "--move", "--copy", "--edit-description",
            "--set-upstream-to", "-u", "--unset-upstream", "add", "set-url", "remove", "rename", "prune", "update"),
    "sort": ("--output",),
    "file": ("-C", "--compile"),
    "rg": ("--pre", "--pre-glob"),
}
# Short options that take an attached value ("-ofile"): matched by prefix.
_FORBIDDEN_PREFIX = {"sort": ("-o",), "tree": ("-o",), "git": ("-c", "-C")}
# Programs that are read-only only without positional arguments.
_NO_POSITIONAL = {"hostname", "date", "whoami", "pwd", "ver", "uname"}
# Programs that write their second positional argument.
_MAX_ONE_POSITIONAL = {"uniq"}

_RISK_PATTERNS: list[tuple[str, str, str]] = [
    ("destructive", "deletes or overwrites data",
     r"(?<![\w./\\-])(rm|rmdir|rd|del|erase|remove-item|ri|shred|truncate|clear-content|mkfs\S*|dd|format|diskpart|"
     r"fdisk|wipefs)(?![\w-])|git\s+(reset\s+--hard|clean|checkout\s+(--|\.)|restore|rebase|branch\s+-D|stash\s+(drop|clear)|"
     r"push\s+.*(--force|-f\b))|\bdrop\s+(table|database|schema)\b|\btruncate\s+table\b"),
    ("publish", "publishes, pushes or sends something outside this machine",
     r"git\s+push|(npm|pnpm|yarn|bun|cargo|gem)\s+publish|twine\s+upload|docker\s+(push|login)|"
     r"(?<![\w./\\-])(gh|glab|vercel|netlify|firebase|heroku|flyctl|aws|az|gcloud|kubectl|terraform|helm|ssh|scp|sftp|rsync|"
     r"sendmail|mail|mutt|send-mailmessage|msmtp|swaks)(?![\w-])"),
    ("system", "changes system or account settings",
     r"(?<![\w./\\-])(sudo|su|runas|doas|passwd|useradd|usermod|userdel|groupadd|crontab|systemctl|service|shutdown|reboot|"
     r"restart-computer|stop-computer|bcdedit|netsh|setx|schtasks|icacls|takeown|chown|chmod|new-service|"
     r"set-executionpolicy|set-itemproperty|new-itemproperty|reg|regedit|sc|launchctl|mount|umount)(?![\w-])|"
     r"net\s+(user|localgroup|share)|start-process\b.*-verb\s+runas"),
    ("install", "installs or updates software",
     r"(?<![\w./\\-])(pip3?|uv|pipx|conda|mamba|npm|pnpm|yarn|bun|cargo|go|gem|composer|dotnet|nuget|apt|apt-get|dnf|yum|"
     r"pacman|zypper|apk|brew|winget|choco|scoop|snap|flatpak)(\.exe)?\s+(.*\s)?(install|add|i|update|upgrade|get|"
     r"sync|restore|tool)\b|-m\s+pip\s+install|install-(module|package|script)|msiexec|(?<![\w./\\-])npx(?![\w-])|"
     r"(curl|wget|iwr|irm)\b.*\|\s*(sh|bash|zsh|iex|powershell|pwsh|python\d?)\b|invoke-expression|(?<![\w./\\-])iex(?![\w-])"),
    ("network", "uses the network",
     r"(?<![\w./\\-])(curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm|start-bitstransfer|nc|ncat|netcat|telnet|ftp|"
     r"tftp|ping|nslookup|dig|certutil|bitsadmin)(\.exe)?(?![\w-])|git\s+(clone|fetch|pull|submodule)|ollama\s+(pull|push|run)|"
     r"https?://"),
]

_HARD_BLOCKS: list[tuple[str, str]] = [
    (r"(?<![\w-])rm\s+(-[a-z]*\s+)*(-[a-z]*r[a-z]*f?|--recursive)\s+(-[a-z]+\s+)*(/|/\*|~|~/|\$home|/home|/usr|/etc|/var|c:\\?)\s*$",
     "recursive delete of a system or home root"),
    (r"(?<![\w-])(rd|rmdir|del|erase)\s+(/[sq]\s+)+[a-z]:\\?\s*$", "recursive delete of a drive root"),
    (r"remove-item\b.*-recurse\b.*\s[a-z]:\\?\s*$|remove-item\s+[a-z]:\\?\s+.*-recurse", "recursive delete of a drive root"),
    (r"(?<![\w-])format(\.com)?\s+[a-z]:", "formatting a drive"),
    (r"(?<![\w-])(mkfs\S*|wipefs|diskpart|fdisk)(?![\w-])", "disk partitioning or formatting"),
    (r"(?<![\w-])dd\b.*\bof=/dev/", "raw write to a device"),
    (r":\(\)\s*\{\s*:\|:&\s*\}\s*;", "fork bomb"),
    (r"(?<![\w-])cipher\s+/w", "free-space wipe"),
    (r">\s*/dev/(sd[a-z]|nvme\d|disk\d)", "raw write to a device"),
]


def hard_block_reason(command: str) -> str:
    lowered = " ".join(command.lower().split())
    for pattern, reason in _HARD_BLOCKS:
        if re.search(pattern, lowered):
            return reason
    return ""


def _split_segments(command: str) -> list[str] | None:
    """Split on ; && || | outside quotes. None = contains constructs we will
    not auto-approve (redirection, substitution, grouping, background)."""
    cleaned = re.sub(r"\s2>&1(?=\s|$)|\s2>\s*(/dev/null|\$null|nul)(?=\s|$)", " ", " " + command + " ")
    segments: list[str] = []
    current = ""
    quote = ""
    i = 0
    while i < len(cleaned):
        ch = cleaned[i]
        if quote:
            current += ch
            if ch == quote:
                quote = ""
            elif ch in "`$" and quote == '"':
                return None
            i += 1
            continue
        if ch in "'\"":
            quote = ch
            current += ch
        elif ch in "`$<>(){}\n\r%^!":
            return None
        elif ch == ";":
            segments.append(current)
            current = ""
        elif ch in "|&":
            if cleaned[i:i + 2] in ("||", "&&"):
                i += 1
            elif ch == "&":
                return None  # background / PowerShell call operator
            segments.append(current)
            current = ""
        else:
            current += ch
        i += 1
    if quote:
        return None
    segments.append(current)
    segments = [s.strip() for s in segments]
    if any(not s for s in segments):
        return None
    return segments


# PowerShell binds a parameter value with a colon as well as a space
# ("-Path:C:\\secret.txt"), and accepts en/em dashes as the parameter prefix.
_PS_BOUND_VALUE = re.compile(r"^[-\u2013\u2014\u2015][A-Za-z]\w*:(.+)$")
# "Name:..." is resolved through a PowerShell drive or provider (HKCU:\Software,
# Env:PATH, FileSystem::C:\Users), never relative to the working directory.
# "Note: text" (a space after the colon) is ordinary text, not such a path.
_PS_QUALIFIED_PATH = re.compile(r"^[^\\/:\s]{2,}:(?!\s)|::")


def _path_escapes(token: str, shell: str, workspace: Path, cwd: Path, *, native: bool = False) -> bool:
    """True when an argument names something outside the workspace.

    ``native`` marks an argument of a separate program (git, pip ...), which
    PowerShell passes on as plain text without applying its own path rules.
    """
    value = token.strip("'\"")
    powershell = shell == "powershell" and not native
    if powershell:
        bound = _PS_BOUND_VALUE.match(value)
        if bound:
            value = bound.group(1).strip("'\"")
    if not value or value.startswith("-"):
        if "=" not in value:
            return False
        value = value.split("=", 1)[1]
    windows = shell in ("powershell", "cmd")
    if windows and re.fullmatch(r"/[a-zA-Z?]{1,3}(:.*)?", value):
        return False  # cmd.exe style switch such as /b or /s
    if value.startswith("~"):
        return True
    if powershell and _PS_QUALIFIED_PATH.search(value) and not re.match(r"https?://", value, re.IGNORECASE):
        return True
    looks_absolute = value.startswith("/") or value.startswith("\\") or re.match(r"^[a-zA-Z]:", value) is not None
    parts = re.split(r"[\\/]", value)
    if not looks_absolute and ".." not in parts:
        return False
    try:
        candidate = Path(value) if looks_absolute else cwd / value
        resolved = Path(os.path.realpath(candidate))
    except (OSError, ValueError):
        return True
    return not _is_within(resolved, workspace)


def _segment_readonly(segment: str, shell: str, workspace: Path, cwd: Path, extra: set[str]) -> bool:
    try:
        tokens = shlex.split(segment, posix=shell == "sh")
    except ValueError:
        return False
    if not tokens:
        return False
    program = tokens[0].strip("'\"").lower()
    program = re.sub(r"\.(exe|cmd|bat|com)$", "", program)
    if "/" in program or "\\" in program:
        return False  # explicit paths to executables are never auto-approved
    args = tokens[1:]
    bare_args = [a.strip("'\"") for a in args]
    if any(_path_escapes(a, shell, workspace, cwd, native=program in _READONLY_SUB) for a in args):
        return False
    forbidden = _FORBIDDEN_ARGS.get(program, ())
    prefixes = _FORBIDDEN_PREFIX.get(program, ())
    for arg in bare_args:
        if arg.split("=", 1)[0] in forbidden or any(arg.startswith(p) for p in prefixes):
            return False
    positional = [a for a in bare_args if not a.startswith("-")]
    if program in extra:
        return True
    if program in _READONLY_SUB:
        first = bare_args[0] if bare_args else ""
        if first not in _READONLY_SUB[program]:
            return False
        if program == "git" and first == "stash":
            return positional[1:] == ["list"]          # bare "git stash" modifies the tree
        if program == "git" and first in ("branch", "tag", "remote"):
            return len(positional) == 1                 # listing only, no create/rename
        return True
    if program in _VERSION_ONLY:
        return len(bare_args) == 1 and bare_args[0] in _VERSION_FLAGS
    if program in _NO_POSITIONAL and positional:
        return False
    if program in _MAX_ONE_POSITIONAL and len(positional) > 1:
        return False
    return program in _READONLY_ANY


def classify_command(command: str, *, shell: str, workspace: Path, cwd: Path,
                     extra_readonly: list[str] | None = None) -> CommandVerdict:
    """Classify a shell command.

    ``readonly`` is deliberately narrow: every pipeline segment must be an
    allow-listed program with no redirection, substitution or path leaving the
    workspace. Everything else is reported with the most serious matching risk
    so the approval prompt can explain *why* it is asking. The risk labels are
    advisory; safety comes from "not provably read-only means ask".
    """
    extra = {c.lower() for c in (extra_readonly or [])}
    segments = _split_segments(command)
    if segments is not None and all(_segment_readonly(s, shell, workspace, cwd, extra) for s in segments):
        return CommandVerdict(True, "read", [])
    lowered = " ".join(command.lower().split())
    reasons: list[str] = []
    risk = ""
    for name, description, pattern in _RISK_PATTERNS:
        if re.search(pattern, lowered):
            reasons.append(description)
            risk = risk or name
    if segments is None and re.search(r"(^|[^2&])>{1,2}", command):
        reasons.append("redirects output into a file")
        risk = risk or "write"
    try:
        tokens = shlex.split(command, posix=shell == "sh")
    except ValueError:
        tokens = command.split()
    native = bool(tokens) and re.sub(r"\.(exe|cmd|bat|com)$", "", tokens[0].strip("'\"").lower()) in _READONLY_SUB
    if any(_path_escapes(t, shell, workspace, cwd, native=native) for t in tokens[1:]):
        reasons.append("names a path outside the workspace")
        risk = risk or "outside_workspace"
    if not risk:
        risk = "execute"
        reasons.append("runs a program that is not on the read-only allow-list")
    return CommandVerdict(False, risk, reasons)
