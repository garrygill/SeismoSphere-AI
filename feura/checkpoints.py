"""File checkpoints: what makes workspace edits reversible.

Before a tool changes, moves or deletes a path, the previous state is saved
under the Feura home directory. ``revert(run_id)`` restores everything a run
touched, newest change first. Deleted paths are moved into the checkpoint area
rather than destroyed, so an approved delete can still be undone.
"""

from __future__ import annotations

import shutil
import time
from pathlib import Path

from .db import Store


class CheckpointStore:
    def __init__(self, store: Store, root: Path) -> None:
        self.store = store
        self.root = root

    def _slot(self, run_id: str) -> Path:
        folder = self.root / run_id
        folder.mkdir(parents=True, exist_ok=True)
        return folder / f"{time.time_ns()}"

    def _record(self, run_id: str, cid: str, op: str, path: Path, *, dst: Path | None = None,
                backup: Path | None = None, existed: bool = False) -> None:
        self.store.execute(
            "INSERT INTO checkpoints(run_id,conversation_id,op,path,dst,backup,existed,created_at) VALUES(?,?,?,?,?,?,?,?)",
            (run_id, cid, op, str(path), str(dst) if dst else None, str(backup) if backup else None, int(existed), time.time()),
        )

    def before_write(self, run_id: str, cid: str, path: Path) -> None:
        """Snapshot *path* the first time a run is about to write it."""
        seen = self.store.one("SELECT 1 AS x FROM checkpoints WHERE run_id=? AND path=? AND op='write'", (run_id, str(path)))
        if seen:
            return
        if path.is_file():
            backup = self._slot(run_id)
            shutil.copy2(path, backup)
            self._record(run_id, cid, "write", path, backup=backup, existed=True)
        else:
            self._record(run_id, cid, "write", path, existed=False)

    def record_move(self, run_id: str, cid: str, src: Path, dst: Path) -> None:
        self._record(run_id, cid, "move", src, dst=dst, existed=True)

    def trash(self, run_id: str, cid: str, path: Path) -> Path:
        """Move *path* into the checkpoint area and record it as deleted."""
        backup = self._slot(run_id)
        shutil.move(str(path), str(backup))
        self._record(run_id, cid, "delete", path, backup=backup, existed=True)
        return backup

    def changes(self, run_id: str) -> list[dict]:
        return self.store.query(
            "SELECT id,op,path,dst,existed,reverted_at FROM checkpoints WHERE run_id=? ORDER BY id", (run_id,))

    def revert(self, run_id: str) -> list[dict]:
        """Undo a run's file changes. Returns one status entry per change."""
        rows = self.store.query("SELECT * FROM checkpoints WHERE run_id=? AND reverted_at IS NULL ORDER BY id DESC", (run_id,))
        results: list[dict] = []
        for row in rows:
            path = Path(row["path"])
            entry = {"op": row["op"], "path": row["path"], "ok": True, "detail": ""}
            try:
                if row["op"] == "write":
                    if row["existed"]:
                        path.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(row["backup"], path)
                        entry["detail"] = "restored previous content"
                    elif path.is_file():
                        path.unlink()
                        entry["detail"] = "removed file created by the run"
                    else:
                        entry["detail"] = "nothing to undo (file no longer exists)"
                elif row["op"] == "move":
                    dst = Path(row["dst"])
                    if dst.exists() and not path.exists():
                        path.parent.mkdir(parents=True, exist_ok=True)
                        shutil.move(str(dst), str(path))
                        entry["detail"] = "moved back"
                    else:
                        entry.update(ok=False, detail="cannot move back: source exists or destination is gone")
                elif row["op"] == "delete":
                    if path.exists():
                        entry.update(ok=False, detail="cannot restore: something else now exists at this path")
                    else:
                        path.parent.mkdir(parents=True, exist_ok=True)
                        shutil.move(row["backup"], str(path))
                        entry["detail"] = "restored deleted item"
            except OSError as exc:
                entry.update(ok=False, detail=f"failed: {exc}")
            if entry["ok"]:
                self.store.execute("UPDATE checkpoints SET reverted_at=? WHERE id=?", (time.time(), row["id"]))
            results.append(entry)
        return results
