import json
from types import SimpleNamespace
import os
import tempfile
import unittest
from unittest.mock import patch

from backend import conversations
from backend import main
from backend.context_manager.manager import ContextManager, SummaryCache
from backend.tests.test_context_manager import FakeSummarizer, FakeTokenizer, config


class SummaryReuseTests(unittest.TestCase):
    def test_same_history_and_tool_result_reused_across_rounds(self):
        cache = SummaryCache()
        summarizer = FakeSummarizer()
        def manager(namespace="conversation-a"):
            return ContextManager(FakeTokenizer(), summarizer, config(), cache_namespace=namespace, summary_cache=cache)
        history = [{"role": "user", "content": "old objective " * 50}]
        first = manager()
        first._summarize_history(history)
        first._summarize_large_text("result " * 130, "a tool result", 100)
        calls = len(summarizer.calls)
        second = manager()
        second._summarize_history(history)
        second._summarize_large_text("result " * 130, "a tool result", 100)
        self.assertEqual(len(summarizer.calls), calls)
        self.assertEqual(second.cache_hits, 2)
        manager("conversation-b")._summarize_history(history)
        self.assertGreater(len(summarizer.calls), calls)

    def test_failed_summary_not_cached_and_cache_is_bounded(self):
        cache = SummaryCache(capacity=1)
        summarizer = FakeSummarizer(fail=True)
        manager = ContextManager(FakeTokenizer(), summarizer, config(), cache_namespace="a", summary_cache=cache)
        history = [{"role": "user", "content": "old objective"}]
        manager._summarize_history(history)
        summarizer.fail = False
        manager._summarize_history(history)
        self.assertEqual(len(summarizer.calls), 2)
        cache.put(b"other", "value")
        self.assertEqual(len(cache.entries), 1)

    def test_timing_logged_without_history_content(self):
        manager = ContextManager(FakeTokenizer(), FakeSummarizer(), config())
        with self.assertLogs("entropy.tools", level="INFO") as logs:
            manager.prepare([{"role": "user", "content": "private unique text"}])
        output = "\n".join(logs.output)
        for field in ("token_count_ms=", "history_selection_ms=", "conversation_summary_ms=", "tool_compaction_ms=", "final_preparation_ms="):
            self.assertIn(field, output)
        self.assertNotIn("private unique text", output)


class InferencePayloadTests(unittest.TestCase):
    def test_final_inference_disables_tools(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self): return b'{"choices":[{"message":{"content":"partial"}}]}'

        prepared = SimpleNamespace(messages=[{"role": "system", "content": "instructions"}])
        with patch.object(main, "ContextManager") as manager, patch.object(main, "urlopen", return_value=Response()) as request:
            manager.return_value.prepare.return_value = prepared
            with self.assertLogs("entropy.tools", level="INFO") as logs:
                result = main._send_chat([], conversation_id="test", final_only=True)
        payload = json.loads(request.call_args.args[0].data)
        self.assertNotIn("tools", payload)
        self.assertNotIn("tool_choice", payload)
        self.assertEqual(manager.call_args.kwargs["tools"], [])
        self.assertEqual(result["content"], "partial")
        self.assertIn("event=qwen_inference", "\n".join(logs.output))


async def inline_thread(function, *args, **kwargs):
    return function(*args, **kwargs)


class RoundLimitTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"ENTROPY_DATA_DIR": self.tmp.name, "ENTROPY_MAX_TOOL_ROUNDS": "10"})
        self.env.start()
        self.thread = patch.object(main.asyncio, "to_thread", inline_thread)
        self.thread.start()
        conversations.initialize()
        self.cid = conversations.create_conversation()["id"]
        conversations.append_user_message(self.cid, "Inspect project")
        conversations.append_tool_call_message(self.cid, [{"id": "done", "type": "function", "function": {"name": "read_file", "arguments": "{}"}}])
        conversations.append_tool_result(self.cid, "done", "file contents")

    def tearDown(self):
        self.thread.stop()
        self.env.stop()
        self.tmp.cleanup()

    async def test_limit_saves_tool_free_partial_without_pending_calls(self):
        with patch.object(main, "_send_chat", return_value={"content": "The file was inspected; other files remain."}) as send:
            response = await main._finish_model_turn(self.cid, {"tool_calls": [{"id": "pending"}]}, 10)
        self.assertTrue(response["partial"])
        self.assertTrue(send.call_args.kwargs["final_only"])
        history = conversations.model_history(self.cid)
        self.assertEqual(history[-1]["role"], "assistant")
        self.assertEqual(history[-2]["tool_call_id"], "done")
        self.assertNotIn("pending", str(history))

    async def test_limit_fallback_on_inference_failure(self):
        with patch.object(main, "_send_chat", side_effect=main.HTTPException(status_code=502)):
            response = await main._finish_model_turn(self.cid, {"tool_calls": [{"id": "pending"}]}, 10)
        self.assertTrue(response["partial"])
        self.assertIn("read_file (1)", response["content"])

    def test_limit_configuration(self):
        self.assertEqual(main._max_tool_rounds(), 10)
        with patch.dict(os.environ, {"ENTROPY_MAX_TOOL_ROUNDS": "4"}):
            self.assertEqual(main._max_tool_rounds(), 4)
        with patch.dict(os.environ, {"ENTROPY_MAX_TOOL_ROUNDS": "invalid"}):
            self.assertEqual(main._max_tool_rounds(), 10)


if __name__ == "__main__":
    unittest.main()
