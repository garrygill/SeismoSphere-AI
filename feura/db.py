"""SQLite persistence: conversations, messages, runs, the action log, project
memory, file checkpoints and the document index.

One connection guarded by a lock; statements are short, so calling them from
the event loop is fine, and long jobs (document import) use worker threads.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Iterable

from .types import Message, ToolCall

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS conversations(
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT 'New chat',
    workspace TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    system_prompt TEXT,            -- frozen for the conversation (stable prefix)
    prompt_key TEXT,               -- hash of system prompt + tool set
    summary TEXT,                  -- compaction summary of messages <= summary_upto
    summary_upto INTEGER NOT NULL DEFAULT 0,
    epoch INTEGER NOT NULL DEFAULT 0,
    elide_upto INTEGER NOT NULL DEFAULT 0,  -- bulky payloads in messages <= this id are shortened
    tasks TEXT NOT NULL DEFAULT '[]',
    token_ratio REAL NOT NULL DEFAULT 1.0
);

CREATE TABLE IF NOT EXISTS messages(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT NOT NULL,
    run_id TEXT,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    tool_calls TEXT,
    tool_call_id TEXT,
    tool_name TEXT,
    is_error INTEGER NOT NULL DEFAULT 0,
    thinking TEXT,
    raw TEXT,
    epoch INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT '',  -- '' or 'notice' (harness-authored user turn)
    created_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id);

CREATE TABLE IF NOT EXISTS runs(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    status TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    provider TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    started_at REAL NOT NULL,
    finished_at REAL,
    steps INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS actions(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    conversation_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    call_id TEXT NOT NULL,
    tool TEXT NOT NULL,
    args TEXT NOT NULL,            -- redacted JSON
    risk TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL DEFAULT '',
    decision_reason TEXT NOT NULL DEFAULT '',
    approval_scope TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    duration_ms INTEGER,
    summary TEXT NOT NULL DEFAULT '',
    output_preview TEXT NOT NULL DEFAULT '',
    sandbox TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_actions_conv ON actions(conversation_id, id);

CREATE TABLE IF NOT EXISTS seen_urls(
    conversation_id TEXT NOT NULL,
    url TEXT NOT NULL,
    PRIMARY KEY(conversation_id, url)
);

CREATE TABLE IF NOT EXISTS memory(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workspace TEXT NOT NULL,
    text TEXT NOT NULL,
    origin TEXT NOT NULL DEFAULT 'assistant',
    conversation_id TEXT,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS checkpoints(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    op TEXT NOT NULL,              -- write | delete | move
    path TEXT NOT NULL,
    dst TEXT,
    backup TEXT,
    existed INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    reverted_at REAL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_run ON checkpoints(run_id, id);

CREATE TABLE IF NOT EXISTS imports(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    root TEXT NOT NULL,
    kind TEXT NOT NULL,            -- file | folder | upload
    label TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT NOT NULL DEFAULT '',
    progress TEXT NOT NULL DEFAULT '',
    n_docs INTEGER NOT NULL DEFAULT 0,
    n_chunks INTEGER NOT NULL DEFAULT 0,
    n_failed INTEGER NOT NULL DEFAULT 0,
    n_embedded INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS documents(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    import_id INTEGER NOT NULL,
    path TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    sha256 TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    mtime REAL NOT NULL DEFAULT 0,
    n_chunks INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    error TEXT NOT NULL DEFAULT '',
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_import ON documents(import_id);

CREATE TABLE IF NOT EXISTS chunks(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id INTEGER NOT NULL,
    import_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    text TEXT NOT NULL,
    locator TEXT NOT NULL DEFAULT '',
    page INTEGER,
    start_line INTEGER,
    end_line INTEGER
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(document_id);
CREATE INDEX IF NOT EXISTS idx_chunks_import ON chunks(import_id);

CREATE TABLE IF NOT EXISTS embeddings(
    chunk_id INTEGER PRIMARY KEY,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vec BLOB NOT NULL
);
"""

# ---- durable execution, permissions, results, helpers (added after 0.1) -----------
SCHEMA += """
CREATE TABLE IF NOT EXISTS workers(
    id TEXT PRIMARY KEY,
    role TEXT NOT NULL,             -- device | cloud
    name TEXT NOT NULL DEFAULT '',
    started_at REAL NOT NULL,
    last_seen REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    state TEXT NOT NULL,            -- queued | running | waiting_input | waiting_approval | waiting_device |
                                    -- paused | completed | failed | cancelled
    trigger TEXT NOT NULL DEFAULT 'user',   -- user | retry | schedule | event | helper
    idempotency_key TEXT UNIQUE,
    owner TEXT,                     -- worker id holding the lease
    location TEXT NOT NULL DEFAULT '',      -- where the last attempt ran
    lease_until REAL NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    message_id INTEGER,             -- the user message this job answers
    needs TEXT NOT NULL DEFAULT '', -- JSON: what a waiting job is waiting for
    reason TEXT NOT NULL DEFAULT '',
    helper_id TEXT,
    grant_id TEXT,
    event_id TEXT,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL,
    finished_at REAL
);
CREATE INDEX IF NOT EXISTS idx_jobs_conv ON jobs(conversation_id, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state);

CREATE TABLE IF NOT EXISTS job_events(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL,
    data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_job_events ON job_events(job_id, id);

CREATE TABLE IF NOT EXISTS decisions(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    job_id TEXT,
    run_id TEXT,
    call_id TEXT,
    helper_id TEXT,
    kind TEXT NOT NULL,             -- approval | scope | question | uncertain | needs_device | review
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | answered | withdrawn
    answer TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    answered_at REAL
);
CREATE INDEX IF NOT EXISTS idx_decisions_conv ON decisions(conversation_id, status);
CREATE INDEX IF NOT EXISTS idx_decisions_call ON decisions(call_id);

CREATE TABLE IF NOT EXISTS grants(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    helper_id TEXT,
    parent_id TEXT,                 -- a Helper's grant lives inside its parent task's grant
    status TEXT NOT NULL DEFAULT 'active',    -- active | paused | revoked
    summary TEXT NOT NULL DEFAULT '',         -- the task this permission was given for
    scope TEXT NOT NULL DEFAULT '{}',
    used TEXT NOT NULL DEFAULT '{}',
    created_at REAL NOT NULL,
    expires_at REAL,
    revoked_at REAL
);
CREATE INDEX IF NOT EXISTS idx_grants_conv ON grants(conversation_id);

CREATE TABLE IF NOT EXISTS operations(
    id TEXT PRIMARY KEY,            -- stable per job + call, also sent to the provider as idempotency key
    conversation_id TEXT NOT NULL,
    job_id TEXT,
    call_id TEXT,
    helper_id TEXT,
    tool TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT '',
    why TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL,           -- prepared | started | confirmed | failed | unknown | undone
    receipt TEXT NOT NULL DEFAULT '{}',
    undo TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_operations_conv ON operations(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS artifacts(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    kind TEXT NOT NULL,             -- checklist | document
    title TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,
    created_at REAL NOT NULL,
    updated_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS artifact_versions(
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,          -- JSON for checklists, Markdown for documents
    author TEXT NOT NULL,           -- feura | user | helper:<id>
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'applied',   -- applied | proposed | declined
    created_at REAL NOT NULL,
    PRIMARY KEY(artifact_id, version)
);

CREATE TABLE IF NOT EXISTS helpers(
    id TEXT PRIMARY KEY,
    parent_id TEXT NOT NULL,        -- the task it belongs to
    conversation_id TEXT NOT NULL,  -- its own run history
    name TEXT NOT NULL,
    instruction TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',    -- draft | active | paused | ended
    shape INTEGER NOT NULL DEFAULT 0,         -- which puff outline it wears
    mode TEXT NOT NULL DEFAULT 'job',         -- job | standing
    agreement TEXT NOT NULL DEFAULT '{}',
    grant_id TEXT,
    last_result TEXT NOT NULL DEFAULT '',
    last_run_at REAL,
    last_checked_at REAL,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS schedules(
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    helper_id TEXT,
    rule TEXT NOT NULL,             -- JSON {"every": "week", "weekday": 4, "time": "16:00"}
    timezone TEXT NOT NULL,
    instruction TEXT NOT NULL,
    notify TEXT NOT NULL DEFAULT 'in_app',
    missed TEXT NOT NULL DEFAULT 'run_once',  -- run_once | skip
    status TEXT NOT NULL DEFAULT 'active',    -- active | paused
    next_run_at REAL,
    last_run_at REAL,
    last_outcome TEXT NOT NULL DEFAULT '',
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS events(
    id TEXT PRIMARY KEY,
    helper_id TEXT NOT NULL,
    source TEXT NOT NULL,           -- folder
    dedupe TEXT NOT NULL,           -- same source content never queues twice for one Helper
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'new',       -- new | running | done | ignored | waiting | cancelled
    outcome TEXT NOT NULL DEFAULT '',
    job_id TEXT,
    created_at REAL NOT NULL,
    processed_at REAL,
    UNIQUE(helper_id, dedupe)
);

CREATE TABLE IF NOT EXISTS shares(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,             -- file | link | text | email | image
    title TEXT NOT NULL,
    source_url TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',  -- workspace-relative file holding what was received
    meta TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',   -- pending | submitted | discarded
    claim TEXT NOT NULL DEFAULT '', -- binds a capture made before sign-in to one browser
    conversation_id TEXT,
    created_at REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_id TEXT,
    helper_id TEXT,
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at REAL NOT NULL,
    read_at REAL
);

CREATE TABLE IF NOT EXISTS inbox_items(
    id TEXT PRIMARY KEY,
    account TEXT NOT NULL DEFAULT '',          -- mailbox id, or 'files' for emails added by hand
    uid TEXT NOT NULL DEFAULT '',
    message_id TEXT NOT NULL,
    sender TEXT NOT NULL DEFAULT '',
    subject TEXT NOT NULL DEFAULT '',
    received_at REAL NOT NULL,
    snippet TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    thread_size INTEGER NOT NULL DEFAULT 1,
    has_quoted INTEGER NOT NULL DEFAULT 0,
    category TEXT NOT NULL DEFAULT '',         -- today | deadline | money | wait
    summary TEXT NOT NULL DEFAULT '',
    due TEXT NOT NULL DEFAULT '',              -- YYYY-MM-DD
    amount TEXT NOT NULL DEFAULT '',
    quote TEXT NOT NULL DEFAULT '',
    sorted_by TEXT NOT NULL DEFAULT '',        -- rule | model | you
    attempts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'new',        -- new | sorted | unsorted | done
    created_at REAL NOT NULL,
    sorted_at REAL,
    UNIQUE(account, message_id)
);

CREATE TABLE IF NOT EXISTS integrations(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,             -- email_smtp | folder
    name TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',        -- never holds secrets
    created_at REAL NOT NULL
);
"""

# Columns added to tables that may already exist in a user's database.
MIGRATIONS = [
    ("conversations", "kind", "TEXT NOT NULL DEFAULT 'task'"),
    ("conversations", "parent_id", "TEXT"),
    ("conversations", "helper_id", "TEXT"),
    ("conversations", "execution", "TEXT NOT NULL DEFAULT 'device'"),
    ("conversations", "cloud_consent", "INTEGER NOT NULL DEFAULT 0"),
    ("runs", "job_id", "TEXT"),
    ("runs", "worker", "TEXT NOT NULL DEFAULT ''"),
    ("runs", "location", "TEXT NOT NULL DEFAULT 'device'"),
]

FTS_SCHEMA = "CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(text, tokenize='porter unicode61')"


def new_id(prefix: str = "") -> str:
    return prefix + uuid.uuid4().hex[:16]


class Store:
    def __init__(self, path: Path | str) -> None:
        self.path = str(path)
        if self.path != ":memory:":
            Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        with self._lock:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA foreign_keys=ON")
            self._db.executescript(SCHEMA)
            for table, column, ddl in MIGRATIONS:
                have = {row["name"] for row in self._db.execute(f"PRAGMA table_info({table})")}
                if column not in have:
                    self._db.execute(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}")
            try:
                self._db.execute(FTS_SCHEMA)
                self.fts_available = True
            except sqlite3.OperationalError:
                # Python builds without FTS5 are rare; keyword search is then
                # served by a slower LIKE scan (see rag.store).
                self.fts_available = False

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # ---- low-level helpers ---------------------------------------------------

    def execute(self, sql: str, params: Iterable[Any] = ()) -> sqlite3.Cursor:
        with self._lock:
            return self._db.execute(sql, tuple(params))

    def query(self, sql: str, params: Iterable[Any] = ()) -> list[dict]:
        with self._lock:
            return [dict(r) for r in self._db.execute(sql, tuple(params)).fetchall()]

    def one(self, sql: str, params: Iterable[Any] = ()) -> dict | None:
        with self._lock:
            row = self._db.execute(sql, tuple(params)).fetchone()
            return dict(row) if row else None

    def transaction(self):
        return _Transaction(self)

    def insert(self, table: str, **fields: Any) -> Any:
        cols = ", ".join(fields)
        marks = ", ".join("?" for _ in fields)
        return self.execute(f"INSERT INTO {table}({cols}) VALUES({marks})", fields.values()).lastrowid

    def update(self, table: str, row_id: Any, **fields: Any) -> int:
        if not fields:
            return 0
        cols = ", ".join(f"{k}=?" for k in fields)
        return self.execute(f"UPDATE {table} SET {cols} WHERE id=?", (*fields.values(), row_id)).rowcount

    def get(self, table: str, row_id: Any) -> dict | None:
        return self.one(f"SELECT * FROM {table} WHERE id=?", (row_id,))

    # ---- meta ----------------------------------------------------------------

    def get_meta(self, key: str, default: str | None = None) -> str | None:
        row = self.one("SELECT value FROM meta WHERE key=?", (key,))
        return row["value"] if row else default

    def set_meta(self, key: str, value: str) -> None:
        self.execute("INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))

    # ---- conversations -------------------------------------------------------

    def create_conversation(self, workspace: str, title: str = "New chat") -> dict:
        cid = new_id("c_")
        now = time.time()
        self.execute(
            "INSERT INTO conversations(id,title,workspace,created_at,updated_at) VALUES(?,?,?,?,?)",
            (cid, title, workspace, now, now),
        )
        return self.get_conversation(cid)  # type: ignore[return-value]

    def get_conversation(self, cid: str) -> dict | None:
        return self.one("SELECT * FROM conversations WHERE id=?", (cid,))

    def list_conversations(self) -> list[dict]:
        return self.query("SELECT id,title,created_at,updated_at,execution FROM conversations "
                          "WHERE kind='task' ORDER BY updated_at DESC")

    def update_conversation(self, cid: str, **fields: Any) -> None:
        if not fields:
            return
        fields["updated_at"] = time.time()
        cols = ", ".join(f"{k}=?" for k in fields)
        self.execute(f"UPDATE conversations SET {cols} WHERE id=?", (*fields.values(), cid))

    def delete_conversation(self, cid: str) -> None:
        with self.transaction():
            for table in ("messages", "runs", "actions", "seen_urls", "jobs", "decisions", "grants", "operations",
                          "notifications"):
                self.execute(f"DELETE FROM {table} WHERE conversation_id=?", (cid,))
            self.execute("DELETE FROM conversations WHERE id=?", (cid,))

    # ---- messages ------------------------------------------------------------

    def add_message(self, cid: str, msg: Message, *, kind: str = "") -> int:
        cur = self.execute(
            "INSERT INTO messages(conversation_id,run_id,role,content,tool_calls,tool_call_id,tool_name,"
            "is_error,thinking,raw,epoch,kind,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                cid, msg.run_id, msg.role, msg.content,
                json.dumps([c.to_dict() for c in msg.tool_calls]) if msg.tool_calls else None,
                msg.tool_call_id, msg.tool_name, int(msg.is_error), msg.thinking,
                json.dumps(msg.raw) if msg.raw is not None else None,
                msg.epoch, kind, time.time(),
            ),
        )
        msg.id = cur.lastrowid
        self.execute("UPDATE conversations SET updated_at=? WHERE id=?", (time.time(), cid))
        return msg.id  # type: ignore[return-value]

    @staticmethod
    def _row_to_message(row: dict) -> Message:
        return Message(
            role=row["role"],
            content=row["content"],
            tool_calls=[ToolCall.from_dict(c) for c in json.loads(row["tool_calls"])] if row["tool_calls"] else [],
            tool_call_id=row["tool_call_id"],
            tool_name=row["tool_name"],
            is_error=bool(row["is_error"]),
            thinking=row["thinking"],
            raw=json.loads(row["raw"]) if row["raw"] else None,
            epoch=row["epoch"],
            run_id=row["run_id"],
            id=row["id"],
        )

    def get_messages(self, cid: str, *, after_id: int = 0) -> list[Message]:
        rows = self.query("SELECT * FROM messages WHERE conversation_id=? AND id>? ORDER BY id", (cid, after_id))
        return [self._row_to_message(r) for r in rows]

    def get_message(self, message_id: int) -> dict | None:
        return self.one("SELECT * FROM messages WHERE id=?", (message_id,))

    def update_message_content(self, message_id: int, content: str) -> None:
        self.execute("UPDATE messages SET content=? WHERE id=?", (content, message_id))

    def message_rows(self, cid: str) -> list[dict]:
        return self.query("SELECT * FROM messages WHERE conversation_id=? ORDER BY id", (cid,))

    # ---- runs ----------------------------------------------------------------

    def create_run(self, cid: str, provider: str, model: str) -> str:
        rid = new_id("r_")
        self.execute(
            "INSERT INTO runs(id,conversation_id,status,provider,model,started_at) VALUES(?,?,?,?,?,?)",
            (rid, cid, "running", provider, model, time.time()),
        )
        return rid

    def update_run(self, rid: str, **fields: Any) -> None:
        if not fields:
            return
        cols = ", ".join(f"{k}=?" for k in fields)
        self.execute(f"UPDATE runs SET {cols} WHERE id=?", (*fields.values(), rid))

    def get_run(self, rid: str) -> dict | None:
        return self.one("SELECT * FROM runs WHERE id=?", (rid,))

    def list_runs(self, cid: str) -> list[dict]:
        return self.query("SELECT * FROM runs WHERE conversation_id=? ORDER BY started_at", (cid,))

    def mark_interrupted_runs(self, alive: Iterable[str] = ()) -> int:
        """Attempts left 'running' by a worker that is gone are closed as
        interrupted. Their job stays open and is continued by the next worker."""
        alive = list(alive)
        only_dead = f" AND worker NOT IN ({','.join('?' for _ in alive)})" if alive else ""
        cur = self.execute(
            f"UPDATE runs SET status='interrupted', reason='the worker stopped while this was running', finished_at=? "
            f"WHERE status IN ('running','waiting_approval','waiting_input'){only_dead}", (time.time(), *alive))
        self.execute("UPDATE actions SET status='interrupted' WHERE status='pending' AND run_id IN "
                     "(SELECT id FROM runs WHERE status='interrupted')")
        return cur.rowcount

    # ---- action log ----------------------------------------------------------

    def add_action(self, **fields: Any) -> int:
        fields.setdefault("ts", time.time())
        cols = ", ".join(fields)
        marks = ", ".join("?" for _ in fields)
        return self.execute(f"INSERT INTO actions({cols}) VALUES({marks})", fields.values()).lastrowid  # type: ignore[return-value]

    def update_action(self, action_id: int, **fields: Any) -> None:
        cols = ", ".join(f"{k}=?" for k in fields)
        self.execute(f"UPDATE actions SET {cols} WHERE id=?", (*fields.values(), action_id))

    def list_actions(self, cid: str | None = None, limit: int = 500) -> list[dict]:
        if cid:
            return self.query("SELECT * FROM actions WHERE conversation_id=? ORDER BY id", (cid,))
        return self.query("SELECT * FROM actions ORDER BY id DESC LIMIT ?", (limit,))

    # ---- URL provenance ------------------------------------------------------

    def add_seen_urls(self, cid: str, urls: Iterable[str]) -> None:
        with self.transaction():
            for url in urls:
                self.execute("INSERT OR IGNORE INTO seen_urls(conversation_id,url) VALUES(?,?)", (cid, url))

    def url_seen(self, cid: str, url: str) -> bool:
        return self.one("SELECT 1 AS x FROM seen_urls WHERE conversation_id=? AND url=?", (cid, url)) is not None

    # ---- project memory ------------------------------------------------------

    def add_memory(self, workspace: str, text: str, origin: str, cid: str | None = None) -> int:
        return self.execute(
            "INSERT INTO memory(workspace,text,origin,conversation_id,created_at) VALUES(?,?,?,?,?)",
            (workspace, text, origin, cid, time.time()),
        ).lastrowid  # type: ignore[return-value]

    def list_memory(self, workspace: str) -> list[dict]:
        return self.query("SELECT * FROM memory WHERE workspace=? ORDER BY id", (workspace,))

    def delete_memory(self, memory_id: int) -> bool:
        return self.execute("DELETE FROM memory WHERE id=?", (memory_id,)).rowcount > 0


class _Transaction:
    """BEGIN/COMMIT wrapper that also holds the store lock (re-entrant)."""

    def __init__(self, store: Store) -> None:
        self.store = store
        self._outer = False

    def __enter__(self):
        self.store._lock.acquire()
        self._outer = not self.store._db.in_transaction
        if self._outer:
            self.store._db.execute("BEGIN")
        return self

    def __exit__(self, exc_type, exc, tb):
        try:
            if self._outer:
                self.store._db.execute("ROLLBACK" if exc_type else "COMMIT")
        finally:
            self.store._lock.release()
        return False
