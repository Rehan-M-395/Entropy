"""SQLite persistence for Entropy AI conversations."""
import os
import json
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4


def database_path() -> Path:
    configured = os.environ.get("ENTROPY_DATA_DIR")
    if configured:
        directory = Path(configured).expanduser()
    elif sys.platform == "win32":
        directory = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming")) / "frontend"
    elif sys.platform == "darwin":
        directory = Path.home() / "Library" / "Application Support" / "frontend"
    else:
        directory = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")) / "frontend"
    directory.mkdir(parents=True, exist_ok=True)
    return directory / "conversations.sqlite3"


def connect() -> sqlite3.Connection:
    db = sqlite3.connect(database_path(), timeout=15)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    db.execute("PRAGMA busy_timeout = 15000")
    return db


def initialize() -> None:
    with connect() as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                title_is_custom INTEGER NOT NULL DEFAULT 0,
                project_id TEXT
            );
            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool')),
                content TEXT NOT NULL,
                created_at TEXT NOT NULL,
                tool_call_id TEXT,
                tool_calls TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_messages_conversation_order
                ON messages(conversation_id, created_at, id);
            CREATE INDEX IF NOT EXISTS idx_conversations_updated
                ON conversations(updated_at DESC);
        """)
        message_sql = db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='messages'").fetchone()["sql"] or ""
        conversation_columns = {row["name"] for row in db.execute("PRAGMA table_info(conversations)")}
        if "project_id" not in conversation_columns:
            # Existing rows remain NULL (global); no workspace metadata exists to assign safely.
            db.execute("ALTER TABLE conversations ADD COLUMN project_id TEXT")
        db.execute("CREATE INDEX IF NOT EXISTS idx_conversations_project_updated ON conversations(project_id, updated_at DESC, id)")
        if "'tool'" not in message_sql:
            db.execute("PRAGMA foreign_keys=OFF")
            db.executescript("""
                BEGIN;
                CREATE TABLE messages_new (
                    id TEXT PRIMARY KEY,
                    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                    role TEXT NOT NULL CHECK(role IN ('user','assistant','tool')),
                    content TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    tool_call_id TEXT,
                    tool_calls TEXT
                );
                INSERT INTO messages_new(id,conversation_id,role,content,created_at)
                    SELECT id,conversation_id,role,content,created_at FROM messages;
                DROP TABLE messages;
                ALTER TABLE messages_new RENAME TO messages;
                COMMIT;
            """)
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("CREATE INDEX IF NOT EXISTS idx_messages_conversation_order ON messages(conversation_id, created_at, id)")
        columns = {row["name"] for row in db.execute("PRAGMA table_info(messages)")}
        if "tool_call_id" not in columns:
            db.execute("ALTER TABLE messages ADD COLUMN tool_call_id TEXT")
        if "tool_calls" not in columns:
            db.execute("ALTER TABLE messages ADD COLUMN tool_calls TEXT")


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def create_conversation(project_id: str | None = None) -> dict:
    stamp, conversation_id = now(), str(uuid4())
    with connect() as db:
        db.execute("INSERT INTO conversations(id,title,created_at,updated_at,project_id) VALUES(?,?,?,?,?)", (conversation_id, "New Chat", stamp, stamp, project_id))
        row = db.execute("SELECT id,title,created_at,updated_at,project_id FROM conversations WHERE id=?", (conversation_id,)).fetchone()
    return dict(row)


def list_conversations(project_id: str | None = None) -> list[dict]:
    with connect() as db:
        rows = db.execute("SELECT id,title,created_at,updated_at,project_id FROM conversations WHERE project_id IS ? ORDER BY updated_at DESC, id", (project_id,)).fetchall()
    return [dict(row) for row in rows]


def get_conversation(conversation_id: str, project_id: str | None = None) -> dict | None:
    with connect() as db:
        conversation = db.execute("SELECT id,title,created_at,updated_at,project_id FROM conversations WHERE id=? AND project_id IS ?", (conversation_id, project_id)).fetchone()
        if not conversation:
            return None
        messages = db.execute("SELECT id,conversation_id,role,content,created_at FROM messages WHERE conversation_id=? AND role IN ('user','assistant') AND tool_calls IS NULL ORDER BY created_at, rowid", (conversation_id,)).fetchall()
    return {**dict(conversation), "messages": [dict(message) for message in messages]}


def rename_conversation(conversation_id: str, title: str, project_id: str | None = None) -> dict | None:
    with connect() as db:
        cursor = db.execute("UPDATE conversations SET title=?, title_is_custom=1, updated_at=? WHERE id=? AND project_id IS ?", (title, now(), conversation_id, project_id))
        row = db.execute("SELECT id,title,created_at,updated_at,project_id FROM conversations WHERE id=?", (conversation_id,)).fetchone() if cursor.rowcount else None
    return dict(row) if row else None


def delete_conversation(conversation_id: str, project_id: str | None = None) -> bool:
    with connect() as db:
        cursor = db.execute("DELETE FROM conversations WHERE id=? AND project_id IS ?", (conversation_id, project_id))
    return cursor.rowcount > 0


def append_user_message(conversation_id: str, content: str) -> dict | None:
    stamp, message_id = now(), str(uuid4())
    title = " ".join(content.split())[:47].rstrip()
    if len(" ".join(content.split())) > 47:
        title += "…"
    with connect() as db:
        conversation = db.execute("SELECT title_is_custom FROM conversations WHERE id=?", (conversation_id,)).fetchone()
        if not conversation:
            return None
        db.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)", (message_id, conversation_id, "user", content, stamp))
        if not conversation["title_is_custom"]:
            db.execute("UPDATE conversations SET title=?, updated_at=? WHERE id=?", (title or "New Chat", stamp, conversation_id))
        else:
            db.execute("UPDATE conversations SET updated_at=? WHERE id=?", (stamp, conversation_id))
        row = db.execute("SELECT id,conversation_id,role,content,created_at FROM messages WHERE id=?", (message_id,)).fetchone()
    return dict(row)


def conversation_messages(conversation_id: str) -> list[dict] | None:
    with connect() as db:
        if not db.execute("SELECT 1 FROM conversations WHERE id=?", (conversation_id,)).fetchone():
            return None
        rows = db.execute("SELECT id,conversation_id,role,content,created_at FROM messages WHERE conversation_id=? ORDER BY created_at, rowid", (conversation_id,)).fetchall()
    return [dict(row) for row in rows]


def append_assistant_message(conversation_id: str, content: str) -> dict | None:
    stamp, message_id = now(), str(uuid4())
    with connect() as db:
        if not db.execute("SELECT 1 FROM conversations WHERE id=?", (conversation_id,)).fetchone():
            return None
        db.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)", (message_id, conversation_id, "assistant", content, stamp))
        db.execute("UPDATE conversations SET updated_at=? WHERE id=?", (stamp, conversation_id))
        row = db.execute("SELECT id,conversation_id,role,content,created_at FROM messages WHERE id=?", (message_id,)).fetchone()
    return dict(row)


def append_tool_call_message(conversation_id: str, tool_calls: list[dict]) -> None:
    stamp = now()
    with connect() as db:
        db.execute("INSERT INTO messages(id,conversation_id,role,content,created_at,tool_calls) VALUES(?,?,?,?,?,?)", (str(uuid4()), conversation_id, "assistant", "", stamp, json.dumps(tool_calls)))
        db.execute("UPDATE conversations SET updated_at=? WHERE id=?", (stamp, conversation_id))


def append_tool_result(conversation_id: str, tool_call_id: str, content: str) -> None:
    with connect() as db:
        db.execute("INSERT INTO messages(id,conversation_id,role,content,created_at,tool_call_id) VALUES(?,?,?,?,?,?)", (str(uuid4()), conversation_id, "tool", content, now(), tool_call_id))


def model_history(conversation_id: str) -> list[dict] | None:
    with connect() as db:
        if not db.execute("SELECT 1 FROM conversations WHERE id=?", (conversation_id,)).fetchone():
            return None
        rows = db.execute("SELECT role,content,tool_call_id,tool_calls FROM messages WHERE conversation_id=? ORDER BY created_at,rowid", (conversation_id,)).fetchall()
    history = []
    for row in rows:
        item = {"role": row["role"], "content": row["content"]}
        if row["tool_call_id"]: item["tool_call_id"] = row["tool_call_id"]
        if row["tool_calls"]:
            item["tool_calls"] = [
                {"id": call["id"], "type": "function", "function": call["function"]}
                for call in json.loads(row["tool_calls"])
            ]
        history.append(item)
    return history
