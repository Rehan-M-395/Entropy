import os
import tempfile
import unittest
import sqlite3
from pathlib import Path

from backend import conversations


class ConversationStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.previous = os.environ.get("ENTROPY_DATA_DIR")
        os.environ["ENTROPY_DATA_DIR"] = self.temp_dir.name
        conversations.initialize()

    def tearDown(self):
        if self.previous is None:
            os.environ.pop("ENTROPY_DATA_DIR", None)
        else:
            os.environ["ENTROPY_DATA_DIR"] = self.previous
        self.temp_dir.cleanup()

    def test_conversation_messages_title_and_cascade(self):
        first = conversations.create_conversation()
        user = conversations.append_user_message(first["id"], "Explain REST APIs")
        conversations.append_assistant_message(first["id"], "They communicate over HTTP.")
        conversations.append_tool_call_message(first["id"], [{"id": "call-1", "type": "function", "function": {"name": "list_files", "arguments": "{}"}}])
        conversations.append_tool_result(first["id"], "call-1", "[]")
        model_history = conversations.model_history(first["id"])
        self.assertEqual(model_history[-2]["tool_calls"][0]["id"], "call-1")
        self.assertEqual(model_history[-1]["tool_call_id"], "call-1")
        loaded = conversations.get_conversation(first["id"])
        self.assertEqual(loaded["title"], "Explain REST APIs")
        self.assertEqual([message["role"] for message in loaded["messages"]], ["user", "assistant"])
        self.assertEqual(user["content"], "Explain REST APIs")
        second = conversations.create_conversation()
        self.assertEqual(conversations.conversation_messages(second["id"]), [])
        conversations.rename_conversation(first["id"], "Manual title")
        conversations.append_user_message(first["id"], "A later message")
        self.assertEqual(conversations.get_conversation(first["id"])["title"], "Manual title")
        conversations.delete_conversation(first["id"])
        self.assertIsNone(conversations.get_conversation(first["id"]))
        self.assertEqual(conversations.get_conversation(second["id"])["messages"], [])

    def test_database_is_outside_workspace(self):
        self.assertEqual(conversations.database_path(), Path(self.temp_dir.name) / "conversations.sqlite3")

    def test_project_migration_preserves_existing_global_history(self):
        database = conversations.database_path()
        database.unlink()
        with sqlite3.connect(database) as db:
            db.executescript("""
                CREATE TABLE conversations (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL, title_is_custom INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE messages (
                    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
                    role TEXT NOT NULL CHECK(role IN ('user','assistant')),
                    content TEXT NOT NULL, created_at TEXT NOT NULL
                );
                INSERT INTO conversations VALUES('legacy-1','Old chat','created','updated',0);
                INSERT INTO messages VALUES('message-1','legacy-1','user','keep this history','created');
            """)
        conversations.initialize()
        legacy = conversations.get_conversation("legacy-1")
        self.assertIsNone(legacy["project_id"])
        self.assertEqual(legacy["messages"][0]["content"], "keep this history")
        self.assertIsNone(conversations.get_conversation("legacy-1", "11111111-1111-4111-8111-111111111111"))

    def test_project_and_global_conversations_are_filtered_independently(self):
        first_project = "11111111-1111-4111-8111-111111111111"
        second_project = "22222222-2222-4222-8222-222222222222"
        first = conversations.create_conversation(first_project)
        second = conversations.create_conversation(second_project)
        global_chat = conversations.create_conversation()
        conversations.append_user_message(first["id"], "first project's private context")
        conversations.append_user_message(second["id"], "second project's private context")
        self.assertEqual([row["id"] for row in conversations.list_conversations(first_project)], [first["id"]])
        self.assertEqual([row["id"] for row in conversations.list_conversations(second_project)], [second["id"]])
        self.assertEqual([row["id"] for row in conversations.list_conversations()], [global_chat["id"]])
        self.assertIsNone(conversations.get_conversation(first["id"], second_project))
        self.assertEqual([row["content"] for row in conversations.model_history(first["id"])], ["first project's private context"])
        self.assertEqual([row["content"] for row in conversations.model_history(second["id"])], ["second project's private context"])
        self.assertTrue(conversations.delete_conversation(first["id"], first_project))
        self.assertIsNotNone(conversations.get_conversation(second["id"], second_project))


if __name__ == "__main__":
    unittest.main()
