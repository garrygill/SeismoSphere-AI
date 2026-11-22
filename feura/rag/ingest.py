"""Document loading and chunking for the retrieval index.

Every chunk keeps a locator (page, line range or paragraph range) so answers
can point back to the exact place in the source file.
"""

from __future__ import annotations

import hashlib
import os
import subprocess
from dataclasses import dataclass
from pathlib import Path

TEXT_EXTENSIONS = {
    ".txt", ".md", ".markdown", ".rst", ".adoc", ".org", ".tex", ".csv", ".tsv", ".log", ".json", ".jsonl",
    ".yaml", ".yml", ".toml", ".ini", ".cfg", ".conf", ".env.example", ".xml", ".html", ".htm", ".css", ".scss",
    ".py", ".pyi", ".ipynb", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".svelte", ".java", ".kt",
    ".kts", ".scala", ".groovy", ".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".cs", ".fs", ".vb", ".go", ".rs",
    ".rb", ".php", ".pl", ".lua", ".r", ".jl", ".swift", ".m", ".mm", ".dart", ".ex", ".exs", ".erl", ".hs",
    ".clj", ".sql", ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1", ".bat", ".cmd", ".dockerfile", ".tf",
    ".gradle", ".cmake", ".make", ".mk", ".proto", ".graphql", ".sol",
}
TEXT_NAMES = {"readme", "license", "licence", "makefile", "dockerfile", "changelog", "contributing", "authors",
              "notice", "copying", "gemfile", "rakefile", "procfile", ".gitignore", ".editorconfig"}
SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "env", ".mypy_cache", ".pytest_cache",
             ".tox", "dist", "build", "target", ".idea", ".vscode", ".next", ".cache", "site-packages", ".gradle"}
SKIP_NAMES = {"package-lock.json", "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "cargo.lock", "uv.lock"}


class IngestError(Exception):
    """A file could not be turned into text. The message is shown to the user."""


@dataclass
class Chunk:
    text: str
    locator: str
    page: int | None = None
    start_line: int | None = None
    end_line: int | None = None


def is_supported(path: Path) -> bool:
    suffix = path.suffix.lower()
    if suffix in (".pdf", ".docx") or suffix in TEXT_EXTENSIONS:
        return True
    return path.name.lower() in TEXT_NAMES or (not suffix and path.name.lower() in TEXT_NAMES)


def discover(root: Path, max_bytes: int) -> tuple[list[Path], list[tuple[Path, str]]]:
    """Return (files to index, [(skipped file, reason)]) for a file or folder."""
    if root.is_file():
        return ([root], []) if is_supported(root) else ([], [(root, "unsupported file type")])
    candidates: list[Path] | None = None
    if (root / ".git").exists():
        # A repository: let git decide what belongs (respects .gitignore).
        try:
            out = subprocess.run(["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                                 capture_output=True, timeout=30)
            if out.returncode == 0:
                candidates = [root / name for name in out.stdout.decode("utf-8", "replace").split("\0") if name]
        except (OSError, subprocess.SubprocessError):
            candidates = None
    if candidates is None:
        candidates = []
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
            candidates += [Path(dirpath) / name for name in sorted(filenames)]
    files: list[Path] = []
    skipped: list[tuple[Path, str]] = []
    for path in candidates:
        if not path.is_file() or path.is_symlink():
            continue
        if any(part in SKIP_DIRS for part in path.relative_to(root).parts[:-1]):
            continue
        if path.name.lower() in SKIP_NAMES or not is_supported(path):
            continue
        try:
            size = path.stat().st_size
        except OSError:
            continue
        if size > max_bytes:
            skipped.append((path, f"larger than {max_bytes // (1024 * 1024)} MB"))
            continue
        files.append(path)
    return files, skipped


def file_sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _decode(data: bytes) -> str:
    if b"\x00" in data[:8192]:
        raise IngestError("binary file")
    for encoding in ("utf-8-sig", "utf-8", "cp1252"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


def _chunk_units(units: list[str], size: int, overlap: int, label: str, *, page: int | None = None,
                 first_index: int = 1, joiner: str = "\n") -> list[Chunk]:
    """Greedy chunking over ordered units (lines or paragraphs) with overlap."""
    chunks: list[Chunk] = []
    start = 0
    total = len(units)
    while start < total:
        end = start
        length = 0
        while end < total and (length == 0 or length + len(units[end]) + 1 <= size):
            length += len(units[end]) + 1
            end += 1
        text = joiner.join(units[start:end]).strip()
        if len(text) > size * 3:           # a single enormous line (minified file)
            text = text[: size * 3]
        if text:
            a, b = first_index + start, first_index + end - 1
            where = f"{label} {a}-{b}" if b > a else f"{label} {a}"
            if page is not None:
                where = f"p. {page}"
            chunks.append(Chunk(text=text, locator=where, page=page, start_line=a, end_line=b))
        if end >= total:
            break
        back = 0
        step = end
        while step - 1 > start and back + len(units[step - 1]) + 1 <= overlap:
            step -= 1
            back += len(units[step]) + 1
        start = max(step, start + 1)
    return chunks


def load_chunks(path: Path, chunk_chars: int, overlap: int) -> list[Chunk]:
    """Extract text from *path* and split it into locatable chunks."""
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        try:
            from pypdf import PdfReader
            reader = PdfReader(str(path))
            if reader.is_encrypted:
                try:
                    reader.decrypt("")
                except Exception as exc:  # noqa: BLE001
                    raise IngestError("PDF is password protected") from exc
            pages = [(i + 1, (page.extract_text() or "")) for i, page in enumerate(reader.pages)]
        except IngestError:
            raise
        except Exception as exc:  # noqa: BLE001 - pypdf raises many types
            raise IngestError(f"could not read PDF: {exc}") from exc
        chunks: list[Chunk] = []
        for number, text in pages:
            lines = [line.strip() for line in text.splitlines() if line.strip()]
            chunks += _chunk_units(lines, chunk_chars, overlap, "p.", page=number)
        if not chunks:
            raise IngestError("no extractable text (a scanned PDF needs OCR, which feura does not do)")
        return chunks
    if suffix == ".docx":
        try:
            import docx
            document = docx.Document(str(path))
            paragraphs = [p.text.strip() for p in document.paragraphs]
            for table in document.tables:
                for row in table.rows:
                    paragraphs.append(" | ".join(cell.text.strip() for cell in row.cells))
        except Exception as exc:  # noqa: BLE001
            raise IngestError(f"could not read Word document: {exc}") from exc
        paragraphs = [p for p in paragraphs if p]
        if not paragraphs:
            raise IngestError("the document contains no text")
        return _chunk_units(paragraphs, chunk_chars, overlap, "paragraphs", joiner="\n\n")
    try:
        text = _decode(path.read_bytes())
    except OSError as exc:
        raise IngestError(f"could not read file: {exc.strerror or exc}") from exc
    if not text.strip():
        raise IngestError("the file is empty")
    return _chunk_units(text.splitlines(), chunk_chars, overlap, "lines")
