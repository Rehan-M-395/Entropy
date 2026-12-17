import json
import unittest

from backend.tool_registry import BY_NAME, TOOLS, validate_tool_call
from backend.main import _safe_tool_arguments


class ToolRegistryTests(unittest.TestCase):
    def test_all_five_tools_are_registered_once(self):
        names = [item["function"]["name"] for item in TOOLS]
        self.assertEqual(set(names), {"list_files", "read_file", "search_files", "search_code", "get_file_info"})
        self.assertEqual(len(names), len(set(names)))
        self.assertTrue(all(item["type"] == "function" for item in TOOLS))

    def test_defaults_and_argument_validation(self):
        self.assertEqual(validate_tool_call("list_files", "{}"), {"path": ".", "recursive": False, "include_hidden": False})
        self.assertEqual(validate_tool_call("read_file", json.dumps({"path": "../secret"}))["path"], "../secret")
        with self.assertRaises(ValueError):
            validate_tool_call("read_file", "[]")
        with self.assertRaises(ValueError):
            validate_tool_call("not_a_tool", "{}")
        with self.assertRaises(ValueError):
            validate_tool_call("search_code", json.dumps({"query": "x", "max_results": 1000}))
        with self.assertRaises(ValueError):
            validate_tool_call("read_file", json.dumps({"path": 42}))

    def test_log_argument_redaction(self):
        safe = _safe_tool_arguments({"path": "src/app.py", "api_token": "private-value", "other_path": ".env.local"})
        self.assertEqual(safe["path"], "src/app.py")
        self.assertEqual(safe["api_token"], "[REDACTED]")
        self.assertEqual(safe["other_path"], "[REDACTED]")


if __name__ == "__main__":
    unittest.main()
