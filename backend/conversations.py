"""SQLite persistence for Entropy AI conversations."""
import os
import json
import base64
import re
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


def attachment_directory() -> Path:
    directory = database_path().parent / "attachments"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    directory = directory.resolve()
    os.chmod(directory, 0o700)
    return directory


def _attachment_path(storage_name: str) -> Path:
    if not re.fullmatch(r"[0-9a-f-]{36}\.(?:png|jpg|webp)", storage_name):
        raise ValueError("Invalid attachment storage name")
    root = attachment_directory()
    path = root / storage_name
    if path.parent.resolve() != root or path.is_symlink():
        raise ValueError("Invalid attachment storage path")
    return path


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
            CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
                filename TEXT NOT NULL,
                media_type TEXT NOT NULL,
                storage_name TEXT NOT NULL UNIQUE,
                size INTEGER NOT NULL CHECK(size > 0),
                created_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_attachments_message ON attachments(message_id);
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
        attachment_rows = db.execute("SELECT id,message_id,filename,media_type,size FROM attachments WHERE conversation_id=? ORDER BY created_at,id", (conversation_id,)).fetchall()
    by_message: dict[str, list[dict]] = {}
    for row in attachment_rows:
        item = dict(row)
        by_message.setdefault(item.pop("message_id"), []).append(item)
    return {**dict(conversation), "messages": [{**dict(message), "attachments": by_message.get(message["id"], [])} for message in messages]}


def create_attachment_file(data: bytes, media_type: str) -> tuple[str, str, Path]:
    attachment_id = str(uuid4())
    extension = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}[media_type]
    storage_name = f"{attachment_id}.{extension}"
    path = _attachment_path(storage_name)
    try:
        with path.open("xb") as handle:
            os.chmod(path, 0o600)
            handle.write(data)
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return attachment_id, storage_name, path


def append_user_message_with_attachments(conversation_id: str, content: str, attachments: list[dict]) -> dict | None:
    stamp, message_id = now(), str(uuid4())
    normalized_content = " ".join(content.split())
    title = normalized_content[:47].rstrip()
    if len(normalized_content) > 47:
        title += "…"
    if not title and attachments:
        title = "Image message"
    with connect() as db:
        conversation = db.execute("SELECT title_is_custom FROM conversations WHERE id=?", (conversation_id,)).fetchone()
        if not conversation:
            return None
        db.execute("INSERT INTO messages(id,conversation_id,role,content,created_at) VALUES(?,?,?,?,?)", (message_id, conversation_id, "user", content, stamp))
        for attachment in attachments:
            db.execute("INSERT INTO attachments(id,conversation_id,message_id,filename,media_type,storage_name,size,created_at) VALUES(?,?,?,?,?,?,?,?)", (
                attachment["id"], conversation_id, message_id, attachment["filename"], attachment["media_type"], attachment["storage_name"], attachment["size"], stamp,
            ))
        if not conversation["title_is_custom"]:
            db.execute("UPDATE conversations SET title=?, updated_at=? WHERE id=?", (title or "New Chat", stamp, conversation_id))
        else:
            db.execute("UPDATE conversations SET updated_at=? WHERE id=?", (stamp, conversation_id))
        row = db.execute("SELECT id,conversation_id,role,content,created_at FROM messages WHERE id=?", (message_id,)).fetchone()
    return {**dict(row), "attachments": [{key: value for key, value in attachment.items() if key != "storage_name"} for attachment in attachments]}


def get_attachment(attachment_id: str, conversation_id: str, project_id: str | None = None) -> tuple[dict, bytes] | None:
    with connect() as db:
        row = db.execute("SELECT a.id,a.filename,a.media_type,a.storage_name,a.size FROM attachments a JOIN conversations c ON c.id=a.conversation_id WHERE a.id=? AND a.conversation_id=? AND c.project_id IS ?", (attachment_id, conversation_id, project_id)).fetchone()
    if not row:
        return None
    metadata = dict(row)
    path = _attachment_path(metadata.pop("storage_name"))
    if not path.is_file():
        return None
    data = path.read_bytes()
    if len(data) != metadata["size"]:
        return None
    return metadata, data


def rename_conversation(conversation_id: str, title: str, project_id: str | None = None) -> dict | None:
    with connect() as db:
        cursor = db.execute("UPDATE conversations SET title=?, title_is_custom=1, updated_at=? WHERE id=? AND project_id IS ?", (title, now(), conversation_id, project_id))
        row = db.execute("SELECT id,title,created_at,updated_at,project_id FROM conversations WHERE id=?", (conversation_id,)).fetchone() if cursor.rowcount else None
    return dict(row) if row else None


def delete_conversation(conversation_id: str, project_id: str | None = None) -> bool:
    with connect() as db:
        stored = db.execute("SELECT a.storage_name FROM attachments a JOIN conversations c ON c.id=a.conversation_id WHERE c.id=? AND c.project_id IS ?", (conversation_id, project_id)).fetchall()
        cursor = db.execute("DELETE FROM conversations WHERE id=? AND project_id IS ?", (conversation_id, project_id))
    if cursor.rowcount:
        for row in stored:
            try:
                _attachment_path(row["storage_name"]).unlink(missing_ok=True)
            except (OSError, ValueError):
                pass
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


def model_history(conversation_id: str, recent_tail_messages: int | None = None) -> list[dict] | None:
    with connect() as db:
        if not db.execute("SELECT 1 FROM conversations WHERE id=?", (conversation_id,)).fetchone():
            return None
        rows = db.execute("SELECT id,role,content,tool_call_id,tool_calls FROM messages WHERE conversation_id=? ORDER BY created_at,rowid", (conversation_id,)).fetchall()
        attachments = db.execute("SELECT message_id,filename,media_type,storage_name FROM attachments WHERE conversation_id=? ORDER BY created_at,id", (conversation_id,)).fetchall()
    by_message: dict[str, list[dict]] = {}
    for image in attachments:
        by_message.setdefault(image["message_id"], []).append(dict(image))
    image_cutoff = 0
    if recent_tail_messages is not None:
        latest_user = max((index for index, row in enumerate(rows) if row["role"] == "user"), default=0)
        image_cutoff = max(0, latest_user - max(0, recent_tail_messages))
    history = []
    for index, row in enumerate(rows):
        item = {"role": row["role"], "content": row["content"]}
        if row["role"] == "user":
            images = by_message.get(row["id"], [])
            if images:
                if index < image_cutoff:
                    names = ", ".join(image["filename"] for image in images)
                    item["content"] = (row["content"] + "\n" if row["content"] else "") + f"[Saved image attachment(s) {names} omitted from this recent context. Reattach them for visual inspection.]"
                else:
                    content = []
                    if row["content"]:
                        content.append({"type": "text", "text": row["content"]})
                    for image in images:
                        data = _attachment_path(image["storage_name"]).read_bytes()
                        encoded = base64.b64encode(data).decode("ascii")
                        content.append({"type": "text", "text": f"Attached image: {image['filename']}"})
                        content.append({"type": "image_url", "image_url": {"url": f"data:{image['media_type']};base64,{encoded}"}})
                    item["content"] = content
        if row["tool_call_id"]: item["tool_call_id"] = row["tool_call_id"]
        if row["tool_calls"]:
            item["tool_calls"] = [
                {"id": call["id"], "type": "function", "function": call["function"]}
                for call in json.loads(row["tool_calls"])
            ]
        history.append(item)
    return history
