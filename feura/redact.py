"""Secret redaction for logs, the UI and model-visible tool output.

Two levels:
  * always: exact values of configured keys and high-confidence token shapes
    (private key blocks, vendor key prefixes, bearer tokens, URL passwords);
  * heuristics (logs and UI only): ``password=...`` style assignments, where a
    false positive costs nothing. They are not applied to text the model must
    edit faithfully, such as file contents.
"""

from __future__ import annotations

import re
from typing import Any

MASK = "[REDACTED]"

_HIGH_CONFIDENCE = [
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----", re.S),
    re.compile(r"\bsk-[A-Za-z0-9_\-]{20,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{30,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9\-]{10,}"),
    re.compile(r"\bAIza[0-9A-Za-z_\-]{35}\b"),
    re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"),
]
_BEARER = re.compile(r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=\-]{16,}")
_URL_PASSWORD = re.compile(r"(?i)\b([a-z][a-z0-9+.\-]*://[^/\s:@]+):([^@\s/]+)@")
_ASSIGNMENT = re.compile(
    r"""(?ix)
    \b((?:[a-z0-9_\-]*)(?:password|passwd|pwd|secret|token|api[_\-]?key|apikey|
        access[_\-]?key|private[_\-]?key|credential)[a-z0-9_\-]*)
    (\s*["']?\s*[:=]\s*)
    ("[^"\n]*"|'[^'\n]*'|[^\s,;&"']+)
    """
)
_SENSITIVE_KEY = re.compile(
    r"(?i)(password|passwd|pwd|secret|token|api[_\-]?key|apikey|access[_\-]?key|"
    r"private[_\-]?key|credential|authorization|cookie)"
)


class Redactor:
    def __init__(self) -> None:
        self._secrets: list[str] = []

    def add_secret(self, value: str | None) -> None:
        """Register an exact secret value (e.g. a configured API key)."""
        if value and len(value) >= 6 and value not in self._secrets:
            self._secrets.append(value)
            self._secrets.sort(key=len, reverse=True)

    def redact(self, text: str, *, heuristics: bool = True) -> str:
        if not text:
            return text
        for secret in self._secrets:
            if secret in text:
                text = text.replace(secret, MASK)
        for pattern in _HIGH_CONFIDENCE:
            text = pattern.sub(MASK, text)
        text = _BEARER.sub(lambda m: f"{m.group(1)} {MASK}", text)
        text = _URL_PASSWORD.sub(lambda m: f"{m.group(1)}:{MASK}@", text)
        if heuristics:
            text = _ASSIGNMENT.sub(lambda m: f"{m.group(1)}{m.group(2)}{MASK}", text)
        return text

    def redact_obj(self, obj: Any, *, heuristics: bool = True) -> Any:
        """Redact every string in a JSON-like structure (for logged arguments)."""
        if isinstance(obj, str):
            return self.redact(obj, heuristics=heuristics)
        if isinstance(obj, dict):
            out = {}
            for key, value in obj.items():
                if isinstance(key, str) and isinstance(value, str) and _SENSITIVE_KEY.search(key):
                    out[key] = MASK
                else:
                    out[key] = self.redact_obj(value, heuristics=heuristics)
            return out
        if isinstance(obj, (list, tuple)):
            return [self.redact_obj(v, heuristics=heuristics) for v in obj]
        return obj
