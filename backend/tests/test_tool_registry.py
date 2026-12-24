import json
import unittest

from backend.tool_registry import BY_NAME, TOOLS, validate_tool_call
from backend.main import SYSTEM_PROMPT, _build_model_messages, _safe_tool_arguments


class ToolRegistryTests(unittest.TestCase):
    def test_all_workspace_tools_are_registered_once(self):
        names = [item["function"]["name"] for item in TOOLS]
        self.assertEqual(set(names), {"list_files", "read_file", "search_files", "search_code", "get_file_info", "create_file", "edit_file", "run_command", "get_terminal_output", "stop_command"})
        self.assertEqual(len(names), len(set(names)))
        self.assertTrue(all(item["type"] == "function" for item in TOOLS))

    def test_defaults_and_argument_validation(self):
        self.assertEqual(validate_tool_call("list_files", "{}"), {"path": ".", "recursive": False, "include_hidden": False})
        self.assertEqual(validate_tool_call("list_files", json.dumps({
            "path": "src", "recursive": True, "max_depth": 4, "include_hidden": True,
        })), {"path": "src", "recursive": True, "max_depth": 4, "include_hidden": True})
        self.assertEqual(validate_tool_call("search_code", json.dumps({
            "query": "load_config", "path": "backend", "file_pattern": "*.py",
            "case_sensitive": True, "max_results": 25,
        }))["file_pattern"], "*.py")
        self.assertEqual(validate_tool_call("read_file", json.dumps({
            "path": "backend/main.py", "start_line": 4, "end_line": 20,
        }))["end_line"], 20)
        self.assertEqual(validate_tool_call("create_file", json.dumps({
            "path": "src/new/module.ts", "content": "export {};",
        })), {"path": "src/new/module.ts", "content": "export {};"})
        self.assertEqual(validate_tool_call("edit_file", json.dumps({
            "path": "src/module.ts", "content": "updated",
        })), {"path": "src/module.ts", "content": "updated"})
        self.assertEqual(validate_tool_call("run_command", json.dumps({"command": "npm test"})), {"working_directory": ".", "timeout": 120000, "command": "npm test"})
        self.assertEqual(validate_tool_call("get_terminal_output", json.dumps({"process_id": "p1"})), {"process_id": "p1"})
        self.assertEqual(validate_tool_call("stop_command", json.dumps({"process_id": "p1"})), {"process_id": "p1"})
        self.assertEqual(validate_tool_call("read_file", json.dumps({"path": "../secret"}))["path"], "../secret")
        with self.assertRaises(ValueError):
            validate_tool_call("read_file", "[]")
        with self.assertRaises(ValueError):
            validate_tool_call("not_a_tool", "{}")
        with self.assertRaises(ValueError):
            validate_tool_call("search_code", json.dumps({"query": "x", "max_results": 1000}))
        with self.assertRaises(ValueError):
            validate_tool_call("read_file", json.dumps({"path": 42}))
        with self.assertRaises(ValueError):
            validate_tool_call("read_file", json.dumps({"path": "backend/main.py", "line": 2}))
        with self.assertRaises(ValueError):
            validate_tool_call("read_file", json.dumps({"path": "backend/main.py", "start_line": 10, "end_line": 4}))
        with self.assertRaises(ValueError):
            validate_tool_call("list_files", json.dumps({"path": ".", "max_depth": 33}))
        with self.assertRaises(ValueError):
            validate_tool_call("create_file", json.dumps({"path": "new.txt"}))
        with self.assertRaises(ValueError):
            validate_tool_call("edit_file", json.dumps({"path": "old.txt", "content": "x", "overwrite": True}))
        with self.assertRaises(ValueError):
            validate_tool_call("run_command", json.dumps({"command": "npm test", "working_directory": "../outside"}))
        with self.assertRaises(ValueError):
            validate_tool_call("run_command", json.dumps({"command": "", "timeout": 10}))

    def test_log_argument_redaction(self):
        safe = _safe_tool_arguments({"path": "src/app.py", "api_token": "private-value", "other_path": ".env.local", "content": "private source", "command": "echo secret"})
        self.assertEqual(safe["path"], "src/app.py")
        self.assertEqual(safe["api_token"], "[REDACTED]")
        self.assertEqual(safe["other_path"], "[REDACTED]")
        self.assertEqual(safe["content"], "[REDACTED]")
        self.assertEqual(safe["command"], "[REDACTED]")

    def test_system_prompt_is_request_scoped_and_added_once(self):
        history = [{"role": "user", "content": "Inspect the app"}, {"role": "assistant", "content": "Earlier answer"}]
        messages = _build_model_messages(history)
        self.assertEqual(messages[0], {"role": "system", "content": SYSTEM_PROMPT})
        self.assertEqual(messages[1:], history)
        self.assertEqual(sum(message["role"] == "system" for message in messages), 1)
        self.assertEqual(sum(message["role"] == "system" for message in _build_model_messages(messages)), 1)
        self.assertNotIn("system", [message["role"] for message in history])
        for instruction in ("independent operations", "sequential calls", "Reuse information", "never invent paths", "stop using tools", "run_command creates a command proposal", "pending as not executed"):
            self.assertIn(instruction.lower(), SYSTEM_PROMPT.lower())

    def test_tool_descriptions_cover_combination_guidance(self):
        descriptions = {tool["function"]["name"]: tool["function"]["description"] for tool in TOOLS}
        self.assertEqual(set(descriptions), {"list_files", "read_file", "search_files", "search_code", "get_file_info", "create_file", "edit_file", "run_command", "get_terminal_output", "stop_command"})
        for description in descriptions.values():
            self.assertTrue(description)
            self.assertRegex(description.lower(), r"independent|together|same response")


if __name__ == "__main__":
    unittest.main()
