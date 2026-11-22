"""Workspace file tools: read, list, find, search, write, edit, move, delete."""

from __future__ import annotations

import fnmatch
import os
import re
import shutil
from pathlib import Path

from pydantic import Field

from ..permissions import Decision
from .base import NeedsDevice, Tool, ToolArgs, ToolContext, ToolError, ToolResult, require

SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", ".mypy_cache", ".pytest_cache",
             ".tox", "dist", "build", "target", ".idea", ".next", ".cache"}
MAX_READ_BYTES = 2_000_000


def read_text(path: Path) -> tuple[str, str]:
    """Return (text, newline style). Raises ToolError for binary/huge files."""
    try:
        size = path.stat().st_size
    except OSError as exc:
        raise ToolError(f"cannot read {path.name}: {exc.strerror or exc}") from exc
    if size > MAX_READ_BYTES:
        raise ToolError(f"{path.name} is {size} bytes; files over {MAX_READ_BYTES} bytes are not read whole. "
                        f"Use search_text to find the relevant part.")
    try:
        data = path.read_bytes()
    except OSError as exc:
        raise ToolError(f"cannot read {path.name}: {exc.strerror or exc}") from exc
    if b"\x00" in data[:8192]:
        raise ToolError(f"{path.name} looks like a binary file")
    for encoding in ("utf-8-sig", "utf-8", "cp1252"):
        try:
            text = data.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = data.decode("latin-1")
    newline = "\r\n" if "\r\n" in text else "\n"
    return text, newline


def rel(ctx: ToolContext, path: Path) -> str:
    try:
        return path.relative_to(ctx.engine.workspace).as_posix() or "."
    except ValueError:
        return str(path)


def walk_files(root: Path, engine, limit: int = 20000):
    """Yield files under *root*, skipping noise directories and symlinked dirs."""
    count = 0
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            count += 1
            if count > limit:
                return
            yield Path(dirpath) / name


class ReadFileArgs(ToolArgs):
    path: str = Field(description="File path, relative to the workspace.")
    start_line: int = Field(1, ge=1, description="First line to return (1-based).")
    max_lines: int = Field(400, ge=1, le=2000, description="Maximum number of lines to return.")


class ReadFile(Tool):
    name = "read_file"
    description = "Read a text file from the workspace. Output is prefixed with line numbers."
    Args = ReadFileArgs

    def check(self, args, ctx):
        return ctx.engine.check_read(args.path)[0]

    async def run(self, args, ctx):
        decision, info = ctx.engine.check_read(args.path)
        require(decision, ctx)
        if not info.path.exists():
            if ctx.role == "cloud":
                # A cloud worker holds only the files uploaded for the task. This one may be on the PC.
                raise NeedsDevice(Path(args.path).name or args.path)
            raise ToolError(f"file not found: {args.path}")
        if info.path.is_dir():
            raise ToolError(f"{args.path} is a directory; use list_dir")
        text, _ = read_text(info.path)
        lines = text.splitlines()
        start = args.start_line - 1
        chunk = lines[start:start + args.max_lines]
        if not chunk and lines:
            raise ToolError(f"start_line {args.start_line} is past the end of the file ({len(lines)} lines)")
        body = "\n".join(f"{start + i + 1}\t{line}" for i, line in enumerate(chunk))
        end = start + len(chunk)
        header = f"{rel(ctx, info.path)} (lines {start + 1}-{end} of {len(lines)})"
        more = "" if end >= len(lines) else f"\n[{len(lines) - end} more lines; call read_file with start_line={end + 1}]"
        return ToolResult(True, f"{header}\n{body}{more}", summary=header, untrusted=True, origin=f"file {rel(ctx, info.path)}")


class ListDirArgs(ToolArgs):
    path: str = Field(".", description="Directory path, relative to the workspace.")
    depth: int = Field(1, ge=1, le=4, description="How many directory levels to list.")


class ListDir(Tool):
    name = "list_dir"
    description = "List files and folders in a workspace directory."
    Args = ListDirArgs

    def check(self, args, ctx):
        return ctx.engine.check_read(args.path, what="list")[0]

    async def run(self, args, ctx):
        decision, info = ctx.engine.check_read(args.path, what="list")
        require(decision, ctx)
        if not info.path.is_dir():
            raise ToolError(f"not a directory: {args.path}")
        lines: list[str] = []

        def visit(folder: Path, level: int, prefix: str) -> None:
            try:
                entries = sorted(folder.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
            except OSError as exc:
                lines.append(f"{prefix}[cannot list: {exc.strerror or exc}]")
                return
            for entry in entries:
                if len(lines) >= 400:
                    return
                if entry.is_dir():
                    lines.append(f"{prefix}{entry.name}/")
                    if level < args.depth and entry.name not in SKIP_DIRS and not entry.is_symlink():
                        visit(entry, level + 1, prefix + "  ")
                else:
                    try:
                        size = entry.stat().st_size
                    except OSError:
                        size = 0
                    lines.append(f"{prefix}{entry.name}  ({size} bytes)")

        visit(info.path, 1, "")
        shown = "\n".join(lines) if lines else "(empty directory)"
        if len(lines) >= 400:
            shown += "\n[listing truncated at 400 entries]"
        return ToolResult(True, f"{rel(ctx, info.path)}/\n{shown}", summary=f"{len(lines)} entries in {rel(ctx, info.path)}")


class FindFilesArgs(ToolArgs):
    pattern: str = Field(description="Glob pattern for file names or paths, e.g. '*.py' or 'src/**/*.ts'.")
    path: str = Field(".", description="Directory to search in, relative to the workspace.")


class FindFiles(Tool):
    name = "find_files"
    description = "Find files by name pattern (glob) inside the workspace."
    Args = FindFilesArgs

    def check(self, args, ctx):
        return ctx.engine.check_read(args.path, what="search")[0]

    async def run(self, args, ctx):
        decision, info = ctx.engine.check_read(args.path, what="search")
        require(decision, ctx)
        if not info.path.is_dir():
            raise ToolError(f"not a directory: {args.path}")
        pattern = args.pattern.replace("\\", "/")
        matches: list[str] = []
        for file in walk_files(info.path, ctx.engine):
            relative = file.relative_to(info.path).as_posix()
            if fnmatch.fnmatch(relative, pattern) or fnmatch.fnmatch(file.name, pattern) or (
                    pattern.startswith("**/") and fnmatch.fnmatch(relative, pattern[3:])):
                matches.append(rel(ctx, file))
                if len(matches) >= 200:
                    break
        if not matches:
            return ToolResult(True, f"no files match '{args.pattern}'", summary="0 files")
        tail = "\n[stopped at 200 matches]" if len(matches) >= 200 else ""
        return ToolResult(True, "\n".join(matches) + tail, summary=f"{len(matches)} files")


class SearchTextArgs(ToolArgs):
    pattern: str = Field(description="Regular expression (Python syntax) to search for.")
    path: str = Field(".", description="File or directory to search, relative to the workspace.")
    glob: str = Field("", description="Optional file name filter such as '*.py'.")
    ignore_case: bool = Field(False, description="Case-insensitive match.")
    max_results: int = Field(60, ge=1, le=300, description="Maximum matching lines to return.")


class SearchText(Tool):
    name = "search_text"
    description = "Search file contents in the workspace with a regular expression. Returns file:line: text."
    Args = SearchTextArgs

    def check(self, args, ctx):
        return ctx.engine.check_read(args.path, what="search")[0]

    async def run(self, args, ctx):
        decision, info = ctx.engine.check_read(args.path, what="search")
        require(decision, ctx)
        try:
            regex = re.compile(args.pattern, re.IGNORECASE if args.ignore_case else 0)
        except re.error as exc:
            raise ToolError(f"invalid regular expression: {exc}") from exc
        if not info.path.exists():
            raise ToolError(f"path not found: {args.path}")
        files = [info.path] if info.path.is_file() else walk_files(info.path, ctx.engine)
        hits: list[str] = []
        scanned = 0
        for file in files:
            if ctx.cancel.is_set():
                break
            if args.glob and not fnmatch.fnmatch(file.name, args.glob):
                continue
            if ctx.engine.resolve(str(file)).sensitive:
                continue  # never surface secret-bearing files through a broad search
            try:
                if file.stat().st_size > 1_000_000:
                    continue
                text, _ = read_text(file)
            except (ToolError, OSError):
                continue
            scanned += 1
            for number, line in enumerate(text.splitlines(), 1):
                if regex.search(line):
                    hits.append(f"{rel(ctx, file)}:{number}: {line.strip()[:240]}")
                    if len(hits) >= args.max_results:
                        break
            if len(hits) >= args.max_results:
                break
        if not hits:
            return ToolResult(True, f"no matches for /{args.pattern}/ in {scanned} files", summary="0 matches")
        tail = f"\n[stopped at {args.max_results} matches]" if len(hits) >= args.max_results else ""
        return ToolResult(True, "\n".join(hits) + tail, summary=f"{len(hits)} matches", untrusted=True,
                          origin="workspace files")


class WriteFileArgs(ToolArgs):
    path: str = Field(description="File path, relative to the workspace. Parent folders are created.")
    content: str = Field(description="Complete new content of the file.")


class WriteFile(Tool):
    name = "write_file"
    description = ("Create a file or replace its whole content. The previous version is checkpointed so the user "
                   "can undo it. Prefer edit_file for small changes to existing files.")
    Args = WriteFileArgs

    def check(self, args, ctx):
        return ctx.engine.check_write(args.path)[0]

    def display_args(self, args):
        text = args.content
        return {"path": args.path, "content": text if len(text) <= 2000 else text[:2000] + f"\n… ({len(text)} chars total)"}

    async def run(self, args, ctx):
        decision, info = ctx.engine.check_write(args.path)
        require(decision, ctx)
        if info.path.is_dir():
            raise ToolError(f"{args.path} is a directory")
        existed = info.path.exists()
        try:
            ctx.checkpoints.before_write(ctx.run_id, ctx.conversation_id, info.path)
            info.path.parent.mkdir(parents=True, exist_ok=True)
            with open(info.path, "w", encoding="utf-8", newline="") as handle:
                handle.write(args.content)
        except OSError as exc:
            raise ToolError(f"could not write {args.path}: {exc.strerror or exc}") from exc
        lines = args.content.count("\n") + (1 if args.content and not args.content.endswith("\n") else 0)
        verb = "replaced" if existed else "created"
        message = f"{verb} {rel(ctx, info.path)} ({lines} lines, {len(args.content.encode('utf-8'))} bytes)"
        return ToolResult(True, message, summary=message, data={"path": rel(ctx, info.path), "created": not existed})


class EditFileArgs(ToolArgs):
    path: str = Field(description="File path, relative to the workspace.")
    old_text: str = Field(description="Exact text to replace. Must match the file exactly, including indentation.")
    new_text: str = Field(description="Replacement text.")
    replace_all: bool = Field(False, description="Replace every occurrence instead of requiring a unique match.")


class EditFile(Tool):
    name = "edit_file"
    description = ("Replace an exact piece of text in an existing file. old_text must occur exactly once unless "
                   "replace_all is true. Read the file first so old_text matches. The change is checkpointed.")
    Args = EditFileArgs

    def check(self, args, ctx):
        return ctx.engine.check_write(args.path, what="edit")[0]

    async def run(self, args, ctx):
        decision, info = ctx.engine.check_write(args.path, what="edit")
        require(decision, ctx)
        if not info.path.is_file():
            raise ToolError(f"file not found: {args.path} (use write_file to create it)")
        if not args.old_text:
            raise ToolError("old_text is empty")
        if args.old_text == args.new_text:
            raise ToolError("old_text and new_text are identical")
        text, newline = read_text(info.path)
        old, new = args.old_text, args.new_text
        if old not in text and newline == "\r\n":
            # The model writes "\n"; the file uses Windows line endings.
            old = old.replace("\r\n", "\n").replace("\n", "\r\n")
            new = new.replace("\r\n", "\n").replace("\n", "\r\n")
        count = text.count(old)
        if count == 0:
            raise ToolError("old_text was not found in the file. Read the file again and copy the text exactly.")
        if count > 1 and not args.replace_all:
            raise ToolError(f"old_text occurs {count} times. Add surrounding lines to make it unique, or set replace_all.")
        updated = text.replace(old, new) if args.replace_all else text.replace(old, new, 1)
        try:
            ctx.checkpoints.before_write(ctx.run_id, ctx.conversation_id, info.path)
            with open(info.path, "w", encoding="utf-8", newline="") as handle:
                handle.write(updated)
        except OSError as exc:
            raise ToolError(f"could not write {args.path}: {exc.strerror or exc}") from exc
        line = text[: text.index(old)].count("\n") + 1
        message = f"edited {rel(ctx, info.path)}: {count if args.replace_all else 1} replacement(s), first at line {line}"
        return ToolResult(True, message, summary=message, data={"path": rel(ctx, info.path)})


class MovePathArgs(ToolArgs):
    source: str = Field(description="Existing file or folder, relative to the workspace.")
    destination: str = Field(description="New path, relative to the workspace.")


class MovePath(Tool):
    name = "move_path"
    description = "Move or rename a file or folder inside the workspace. The user can undo it."
    Args = MovePathArgs

    def _decide(self, args, ctx) -> tuple[Decision, object, object]:
        src_decision, src = ctx.engine.check_write(args.source, what="move")
        dst_decision, dst = ctx.engine.check_write(args.destination, what="move to")
        for decision in (src_decision, dst_decision):
            if decision.action == "deny":
                return decision, src, dst
        for decision in (src_decision, dst_decision):
            if decision.action == "ask":
                return decision, src, dst
        if dst.path.exists():
            return Decision.ask(f"overwrite existing {dst.path.name} by moving onto it", "destructive"), src, dst
        return Decision.allow("reversible move inside the workspace", "write"), src, dst

    def check(self, args, ctx):
        return self._decide(args, ctx)[0]

    async def run(self, args, ctx):
        decision, src, dst = self._decide(args, ctx)
        require(decision, ctx)
        if not src.path.exists():
            raise ToolError(f"source not found: {args.source}")
        try:
            if dst.path.exists():
                ctx.checkpoints.trash(ctx.run_id, ctx.conversation_id, dst.path)
            dst.path.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src.path), str(dst.path))
            ctx.checkpoints.record_move(ctx.run_id, ctx.conversation_id, src.path, dst.path)
        except OSError as exc:
            raise ToolError(f"move failed: {exc.strerror or exc}") from exc
        message = f"moved {rel(ctx, src.path)} -> {rel(ctx, dst.path)}"
        return ToolResult(True, message, summary=message)


class DeletePathArgs(ToolArgs):
    path: str = Field(description="File or folder to delete, relative to the workspace.")


class DeletePath(Tool):
    name = "delete_path"
    description = "Delete a file or folder. Always requires the user's approval."
    Args = DeletePathArgs

    def check(self, args, ctx):
        return ctx.engine.check_delete(args.path)[0]

    async def run(self, args, ctx):
        decision, info = ctx.engine.check_delete(args.path)
        require(decision, ctx)
        if not info.path.exists() and not info.path.is_symlink():
            raise ToolError(f"path not found: {args.path}")
        try:
            ctx.checkpoints.trash(ctx.run_id, ctx.conversation_id, info.path)
        except OSError as exc:
            raise ToolError(f"delete failed: {exc.strerror or exc}") from exc
        message = f"deleted {rel(ctx, info.path)} (kept in feura's checkpoint area; the user can restore it)"
        return ToolResult(True, message, summary=f"deleted {rel(ctx, info.path)}")


FILE_TOOLS = [ReadFile, ListDir, FindFiles, SearchText, WriteFile, EditFile, MovePath, DeletePath]
