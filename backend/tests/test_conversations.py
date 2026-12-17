import os
import tempfile
import unittest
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


if __name__ == "__main__":
    unittest.main()
