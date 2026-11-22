"""Retrieval index over imported documents.

This is retrieval memory, not training: imported text is stored in a local
SQLite index and looked up at question time. The model's weights never change.
Keyword search (SQLite FTS5, BM25) always works; semantic search is added when
an embedding model is available, and the two are fused by reciprocal rank.
"""

from __future__ import annotations

import re
import shutil
import time
from pathlib import Path

import numpy as np

from ..db import Store
from .ingest import IngestError, discover, file_sha256, load_chunks

_STOPWORDS = {"the", "a", "an", "and", "or", "of", "to", "in", "is", "are", "was", "for", "on", "it", "that",
              "this", "with", "as", "at", "by", "be", "what", "which", "who", "how", "does", "do", "did", "my"}


class Embedder:
    """Embedding calls through a provider. Marks itself unavailable on failure
    so imports and searches degrade to keyword search and say so."""

    def __init__(self, provider, model: str, batch_size: int = 16) -> None:
        self.provider = provider
        self.model = model
        self.batch_size = batch_size
        self.available = True
        self.error = ""

    async def embed(self, texts: list[str]) -> list[list[float]]:
        out: list[list[float]] = []
        for i in range(0, len(texts), self.batch_size):
            out += await self.provider.embed(texts[i:i + self.batch_size], self.model)
        return out


class KnowledgeBase:
    def __init__(self, store: Store, config, uploads_dir: Path) -> None:
        self.store = store
        self.config = config
        self.uploads_dir = uploads_dir
        self._matrix_cache: tuple[str, int, np.ndarray, np.ndarray] | None = None
        self._version = 0

    # ---- imports ---------------------------------------------------------------

    def list_imports(self) -> list[dict]:
        imports = self.store.query("SELECT * FROM imports ORDER BY id DESC")
        for item in imports:
            item["failed"] = self.store.query(
                "SELECT rel_path, error FROM documents WHERE import_id=? AND status='error' ORDER BY rel_path LIMIT 50",
                (item["id"],))
        return imports

    def get_import(self, import_id: int) -> dict | None:
        return self.store.one("SELECT * FROM imports WHERE id=?", (import_id,))

    def create_import(self, root: Path, kind: str, label: str | None = None) -> int:
        existing = self.store.one("SELECT id FROM imports WHERE root=? AND kind=?", (str(root), kind))
        if existing:
            return existing["id"]
        now = time.time()
        return self.store.execute(
            "INSERT INTO imports(root,kind,label,status,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            (str(root), kind, label or root.name, "pending", now, now)).lastrowid  # type: ignore[return-value]

    def _set(self, import_id: int, **fields) -> None:
        fields["updated_at"] = time.time()
        cols = ", ".join(f"{k}=?" for k in fields)
        self.store.execute(f"UPDATE imports SET {cols} WHERE id=?", (*fields.values(), import_id))

    def _drop_document(self, doc_id: int) -> None:
        ids = [r["id"] for r in self.store.query("SELECT id FROM chunks WHERE document_id=?", (doc_id,))]
        for chunk_id in ids:
            if self.store.fts_available:
                self.store.execute("DELETE FROM chunks_fts WHERE rowid=?", (chunk_id,))
            self.store.execute("DELETE FROM embeddings WHERE chunk_id=?", (chunk_id,))
        self.store.execute("DELETE FROM chunks WHERE document_id=?", (doc_id,))
        self.store.execute("DELETE FROM documents WHERE id=?", (doc_id,))

    def index_import(self, import_id: int) -> dict:
        """(Re)index one import: add new files, re-read changed ones, drop
        files that disappeared. Blocking; call from a worker thread."""
        item = self.get_import(import_id)
        if item is None:
            raise KeyError(import_id)
        root = Path(item["root"])
        cfg = self.config.knowledge
        self._set(import_id, status="indexing", error="", progress="scanning files")
        if not root.exists():
            self._set(import_id, status="error", error=f"path not found: {root}", progress="")
            return {"error": "path not found"}
        files, skipped = discover(root, cfg.max_file_mb * 1024 * 1024)
        base = root if root.is_dir() else root.parent
        known = {d["path"]: d for d in self.store.query("SELECT * FROM documents WHERE import_id=?", (import_id,))}
        stats = {"added": 0, "updated": 0, "unchanged": 0, "removed": 0, "failed": 0}
        present = set()
        for index, path in enumerate(files, 1):
            present.add(str(path))
            if index % 10 == 0 or index == len(files):
                self._set(import_id, progress=f"reading {index}/{len(files)} files")
            rel = path.relative_to(base).as_posix()
            try:
                stat = path.stat()
                digest = file_sha256(path)
            except OSError as exc:
                self._store_failed(import_id, known.get(str(path)), path, rel, f"unreadable: {exc.strerror or exc}")
                stats["failed"] += 1
                continue
            old = known.get(str(path))
            if old and old["sha256"] == digest and old["status"] == "ok":
                stats["unchanged"] += 1
                continue
            try:
                chunks = load_chunks(path, cfg.chunk_chars, cfg.chunk_overlap)
            except IngestError as exc:
                self._store_failed(import_id, old, path, rel, str(exc))
                stats["failed"] += 1
                continue
            with self.store.transaction():
                if old:
                    self._drop_document(old["id"])
                doc_id = self.store.execute(
                    "INSERT INTO documents(import_id,path,rel_path,sha256,size,mtime,n_chunks,status,updated_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (import_id, str(path), rel, digest, stat.st_size, stat.st_mtime, len(chunks), "ok", time.time())).lastrowid
                for seq, chunk in enumerate(chunks):
                    chunk_id = self.store.execute(
                        "INSERT INTO chunks(document_id,import_id,seq,text,locator,page,start_line,end_line) "
                        "VALUES(?,?,?,?,?,?,?,?)",
                        (doc_id, import_id, seq, chunk.text, chunk.locator, chunk.page, chunk.start_line, chunk.end_line)).lastrowid
                    if self.store.fts_available:
                        self.store.execute("INSERT INTO chunks_fts(rowid,text) VALUES(?,?)", (chunk_id, chunk.text))
            stats["updated" if old else "added"] += 1
        for path_text, doc in known.items():
            if path_text not in present:
                with self.store.transaction():
                    self._drop_document(doc["id"])
                stats["removed"] += 1
        for path, reason in skipped:
            self._store_failed(import_id, None, path, path.relative_to(base).as_posix(), f"skipped: {reason}")
            stats["failed"] += 1
        self._version += 1
        self._refresh_counts(import_id)
        self._set(import_id, status="indexed", progress="")
        return stats

    def _store_failed(self, import_id: int, old: dict | None, path: Path, rel: str, error: str) -> None:
        with self.store.transaction():
            if old:
                self._drop_document(old["id"])
            self.store.execute("DELETE FROM documents WHERE import_id=? AND path=?", (import_id, str(path)))
            self.store.execute(
                "INSERT INTO documents(import_id,path,rel_path,n_chunks,status,error,updated_at) VALUES(?,?,?,?,?,?,?)",
                (import_id, str(path), rel, 0, "error", error, time.time()))

    def _refresh_counts(self, import_id: int) -> None:
        docs = self.store.one("SELECT COUNT(*) AS n FROM documents WHERE import_id=? AND status='ok'", (import_id,))["n"]
        failed = self.store.one("SELECT COUNT(*) AS n FROM documents WHERE import_id=? AND status='error'", (import_id,))["n"]
        chunks = self.store.one("SELECT COUNT(*) AS n FROM chunks WHERE import_id=?", (import_id,))["n"]
        embedded = self.store.one(
            "SELECT COUNT(*) AS n FROM embeddings e JOIN chunks c ON c.id=e.chunk_id WHERE c.import_id=?", (import_id,))["n"]
        self._set(import_id, n_docs=docs, n_failed=failed, n_chunks=chunks, n_embedded=embedded)

    def delete_import(self, import_id: int) -> bool:
        item = self.get_import(import_id)
        if item is None:
            return False
        with self.store.transaction():
            for doc in self.store.query("SELECT id FROM documents WHERE import_id=?", (import_id,)):
                self._drop_document(doc["id"])
            self.store.execute("DELETE FROM documents WHERE import_id=?", (import_id,))
            self.store.execute("DELETE FROM imports WHERE id=?", (import_id,))
        if item["kind"] == "upload":
            root = Path(item["root"])
            folder = root if root.is_dir() else root.parent
            if folder.parent == self.uploads_dir:  # only remove Feura's own copy
                shutil.rmtree(folder, ignore_errors=True)
        self._version += 1
        return True

    # ---- embeddings ------------------------------------------------------------

    async def embed_missing(self, import_id: int, embedder: Embedder | None) -> int:
        """Embed chunks that have no vector for the current embedding model."""
        if embedder is None or not embedder.available:
            return 0
        rows = self.store.query(
            "SELECT c.id, c.text FROM chunks c LEFT JOIN embeddings e ON e.chunk_id=c.id AND e.model=? "
            "WHERE c.import_id=? AND e.chunk_id IS NULL ORDER BY c.id", (embedder.model, import_id))
        done = 0
        for i in range(0, len(rows), embedder.batch_size):
            batch = rows[i:i + embedder.batch_size]
            try:
                vectors = await embedder.embed([r["text"][:6000] for r in batch])
            except Exception as exc:  # noqa: BLE001 - report and fall back to keyword search
                embedder.available = False
                embedder.error = str(exc)
                break
            with self.store.transaction():
                for row, vector in zip(batch, vectors):
                    arr = np.asarray(vector, dtype=np.float32)
                    self.store.execute(
                        "INSERT OR REPLACE INTO embeddings(chunk_id,model,dim,vec) VALUES(?,?,?,?)",
                        (row["id"], embedder.model, int(arr.shape[0]), arr.tobytes()))
            done += len(batch)
            self._set(import_id, progress=f"embedding {done}/{len(rows)} passages")
        self._version += 1
        self._refresh_counts(import_id)
        self._set(import_id, progress="")
        return done

    def _matrix(self, model: str) -> tuple[np.ndarray, np.ndarray]:
        cache = self._matrix_cache
        if cache and cache[0] == model and cache[1] == self._version:
            return cache[2], cache[3]
        rows = self.store.query("SELECT chunk_id, dim, vec FROM embeddings WHERE model=?", (model,))
        if not rows:
            ids, matrix = np.zeros(0, dtype=np.int64), np.zeros((0, 1), dtype=np.float32)
        else:
            dim = rows[0]["dim"]
            rows = [r for r in rows if r["dim"] == dim]
            ids = np.asarray([r["chunk_id"] for r in rows], dtype=np.int64)
            matrix = np.vstack([np.frombuffer(r["vec"], dtype=np.float32) for r in rows])
            norms = np.linalg.norm(matrix, axis=1, keepdims=True)
            matrix = matrix / np.where(norms == 0, 1, norms)
        self._matrix_cache = (model, self._version, ids, matrix)
        return ids, matrix

    # ---- search ----------------------------------------------------------------

    def _keyword(self, query: str, limit: int) -> list[int]:
        tokens = [t for t in re.findall(r"\w+", query.lower()) if len(t) > 1 and t not in _STOPWORDS][:24]
        if not tokens:
            return []
        if self.store.fts_available:
            match = " OR ".join(f'"{t}"' for t in tokens)
            try:
                rows = self.store.query(
                    "SELECT rowid FROM chunks_fts WHERE chunks_fts MATCH ? ORDER BY bm25(chunks_fts) LIMIT ?", (match, limit))
                return [r["rowid"] for r in rows]
            except Exception:  # noqa: BLE001 - malformed query; fall through to the scan
                pass
        scored = []
        for row in self.store.query("SELECT id, text FROM chunks"):
            text = row["text"].lower()
            score = sum(text.count(t) for t in tokens)
            if score:
                scored.append((score, row["id"]))
        return [cid for _, cid in sorted(scored, reverse=True)[:limit]]

    async def search(self, query: str, top_k: int, embedder: Embedder | None = None) -> tuple[list[dict], str]:
        """Return (hits, mode) where mode is 'keyword' or 'keyword+semantic'."""
        pool = max(30, top_k * 6)
        keyword_ids = self._keyword(query, pool)
        semantic_ids: list[int] = []
        mode = "keyword"
        if embedder is not None and embedder.available:
            ids, matrix = self._matrix(embedder.model)
            if len(ids):
                try:
                    vector = np.asarray((await embedder.embed([query]))[0], dtype=np.float32)
                    if vector.shape[0] == matrix.shape[1]:
                        norm = np.linalg.norm(vector) or 1.0
                        scores = matrix @ (vector / norm)
                        order = np.argsort(-scores)[:pool]
                        semantic_ids = [int(ids[i]) for i in order]
                        mode = "keyword+semantic"
                except Exception as exc:  # noqa: BLE001
                    embedder.available = False
                    embedder.error = str(exc)
        fused: dict[int, float] = {}
        for ranking in (keyword_ids, semantic_ids):
            for rank, chunk_id in enumerate(ranking):
                fused[chunk_id] = fused.get(chunk_id, 0.0) + 1.0 / (60 + rank)
        best = sorted(fused.items(), key=lambda kv: kv[1], reverse=True)[:top_k]
        hits: list[dict] = []
        for chunk_id, score in best:
            row = self.store.one(
                "SELECT c.id, c.text, c.locator, c.page, c.start_line, c.end_line, d.path, d.rel_path, "
                "i.label, i.kind FROM chunks c JOIN documents d ON d.id=c.document_id JOIN imports i ON i.id=c.import_id "
                "WHERE c.id=?", (chunk_id,))
            if not row:
                continue
            name = row["rel_path"] if row["kind"] != "folder" else f"{row['label']}/{row['rel_path']}"
            row["citation"] = f"{name}, {row['locator']}"
            row["score"] = round(score, 5)
            hits.append(row)
        return hits, mode

    def stats(self) -> dict:
        return {
            "imports": self.store.one("SELECT COUNT(*) AS n FROM imports")["n"],
            "documents": self.store.one("SELECT COUNT(*) AS n FROM documents WHERE status='ok'")["n"],
            "chunks": self.store.one("SELECT COUNT(*) AS n FROM chunks")["n"],
            "embedded": self.store.one("SELECT COUNT(*) AS n FROM embeddings")["n"],
            "fts": self.store.fts_available,
        }

    def source_names(self, limit: int = 12) -> list[str]:
        return [r["label"] for r in self.store.query("SELECT label FROM imports ORDER BY id DESC LIMIT ?", (limit,))]
