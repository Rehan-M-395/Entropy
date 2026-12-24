import json
import unittest
from unittest.mock import patch

from backend.context_manager.compaction import compact_known_result
from backend.context_manager.manager import ContextManager, ContextOverflowError, SummaryCache
from backend.context_manager.summarizer import QwenSummarizer, SummaryInputTooLarge, SummarizationError
from backend.tests.test_context_manager import FakeTokenizer, config


class BatchSummarizer:
    base_url = "http://test"
    model = "test"
    max_output_tokens = 700
    output_budget = 5000

    def __init__(self, fail=False, max_items=None):
        self.calls = []
        self.request_count = 0
        self.inference_ms = 0
        self.fail = fail
        self.max_items = max_items

    def summarize_tools(self, items, focus):
        if self.max_items and len(items) > self.max_items:
            raise SummaryInputTooLarge("too large")
        self.calls.append((items, focus))
        self.request_count += 1
        self.inference_ms += 5
        if self.fail:
            raise SummarizationError("unavailable")
        return {item["id"]: "Evidence: backend/main.py:42 reports an error." for item in items}


def settings(**overrides):
    values = dict(context_limit=32768, input_target=28000, output_reserve=2048,
                  safety_margin=2048, summary_input_tokens=5000,
                  summary_output_tokens=700, tool_result_threshold=300)
    values.update(overrides)
    return config(**values)


def history(results, name="read_file"):
    calls = [{"id": f"call-{i}", "type": "function",
              "function": {"name": name, "arguments": json.dumps({"path": f"src/{i}.py"})}}
             for i in range(len(results))]
    return [{"role": "user", "content": "Find the payment failure"},
            {"role": "assistant", "content": "", "tool_calls": calls},
            *({"role": "tool", "tool_call_id": f"call-{i}", "content": value}
              for i, value in enumerate(results))]


class ToolCompactionTests(unittest.TestCase):
    def test_large_file_keeps_exact_relevant_lines_and_marks_omissions(self):
        source = ["ordinary = 1\n"] * 200
        source[90] = "def payment_failure():\n"
        source[91] = "    raise ValueError('payment failed')\n"
        raw = json.dumps({"path": "src/pay.py", "start_line": 10, "end_line": 209,
                          "line_count": 200, "content": "".join(source)})
        tokenizer = FakeTokenizer()
        result = compact_known_result(raw, "read_file", "payment failure", 300, tokenizer.count_text)
        self.assertIsNotNone(result)
        parsed = json.loads(result)
        self.assertEqual(parsed["path"], "src/pay.py")
        self.assertTrue(parsed["omitted_line_ranges"])
        self.assertIn("raise ValueError('payment failed')", str(parsed["excerpts"]))
        self.assertLessEqual(tokenizer.count_text(result), 300)
        for excerpt in parsed["excerpts"]:
            a, b = excerpt["start_line"] - 10, excerpt["end_line"] - 10
            self.assertEqual(excerpt["text"], "".join(source[a:b + 1]))

    def test_known_search_results_preserve_all_matches_and_errors(self):
        raw = json.dumps({"matches": [{"path": "a.py", "line": i, "text": f"error {i}"}
                                     for i in range(1, 5)], "truncated": False}, indent=2)
        result = compact_known_result(raw, "search_code", "", 500, FakeTokenizer().count_text)
        parsed = json.loads(result)
        self.assertEqual(parsed["matches"]["a.py"], [[i, f"error {i}"] for i in range(1, 5)])
        self.assertFalse(parsed["truncated"])
        self.assertIsNone(compact_known_result("not json", "read_file", "", 100, FakeTokenizer().count_text))

    def test_multiple_opaque_results_are_batched_and_ids_preserved(self):
        raw = ["evidence " * 450 for _ in range(5)]
        original = history(raw)
        working = [dict(m) for m in original]
        summarizer = BatchSummarizer()
        manager = ContextManager(FakeTokenizer(), summarizer, settings(), cache_namespace="c", summary_cache=SummaryCache())
        with self.assertLogs("entropy.tools", level="INFO") as logs:
            count = manager._compact_tools(working)
        self.assertEqual(count, 5)
        self.assertLess(len(summarizer.calls), 5)
        self.assertEqual([m["tool_call_id"] for m in working[2:]], [f"call-{i}" for i in range(5)])
        self.assertEqual([m["content"] for m in original[2:]], raw)
        self.assertTrue(all("Tool result summary" in m["content"] for m in working[2:]))
        self.assertIn("summary_requests=", "\n".join(logs.output))
        self.assertIn("summary_inference_ms=", "\n".join(logs.output))

    def test_cache_includes_content_focus_and_arguments(self):
        summarizer, cache = BatchSummarizer(), SummaryCache()
        def run(content, focus):
            manager = ContextManager(FakeTokenizer(), summarizer, settings(), cache_namespace="c", summary_cache=cache)
            messages = history([content])
            messages[0]["content"] = focus
            manager._compact_tools(messages)
            return manager
        run("alpha " * 500, "first")
        second = run("alpha " * 500, "first")
        self.assertGreater(second.cache_hits, 0)
        self.assertEqual(len(summarizer.calls), 1)
        run("beta " * 500, "first")
        run("alpha " * 500, "second")
        self.assertEqual(len(summarizer.calls), 3)

    def test_failed_summary_keeps_original_and_overflow_is_explicit(self):
        raw = "important source " * 1000
        messages = history([raw])
        manager = ContextManager(FakeTokenizer(), BatchSummarizer(fail=True),
                                 settings(input_target=500), cache_namespace="c", summary_cache=SummaryCache())
        with self.assertRaises(ContextOverflowError):
            manager.prepare(messages)
        self.assertEqual(messages[-1]["content"], raw)
        self.assertEqual(messages[-1]["tool_call_id"], "call-0")

    def test_oversize_batch_splits_without_losing_results(self):
        summarizer = BatchSummarizer(max_items=1)
        manager = ContextManager(FakeTokenizer(), summarizer, settings())
        messages = history(["evidence " * 450 for _ in range(3)])
        self.assertEqual(manager._compact_tools(messages), 3)
        self.assertEqual(len(summarizer.calls), 3)

    def test_very_large_result_covers_every_chunk(self):
        summarizer = BatchSummarizer()
        manager = ContextManager(FakeTokenizer(), summarizer, settings())
        raw = "".join(f"line_{i} evidence\n" for i in range(12000))
        messages = history([raw])
        self.assertEqual(manager._compact_tools(messages), 1)
        pieces = [item["text"] for batch, _ in summarizer.calls for item in batch]
        self.assertEqual("".join(pieces), raw)
        self.assertGreater(len(pieces), 1)
        self.assertEqual(messages[-1]["tool_call_id"], "call-0")

    def test_changed_arguments_do_not_reuse_summary(self):
        summarizer, cache = BatchSummarizer(), SummaryCache()
        for path in ("a.py", "b.py"):
            manager = ContextManager(FakeTokenizer(), summarizer, settings(), cache_namespace="c", summary_cache=cache)
            messages = history(["alpha " * 500])
            messages[1]["tool_calls"][0]["function"]["arguments"] = json.dumps({"path": path})
            manager._compact_tools(messages)
        self.assertEqual(len(summarizer.calls), 2)

    def test_oversized_single_prompt_is_split(self):
        class LimitedSummarizer(BatchSummarizer):
            def summarize_tools(self, items, focus):
                if any(len(item["text"]) > 500 for item in items):
                    raise SummaryInputTooLarge("too large")
                return super().summarize_tools(items, focus)
        summarizer = LimitedSummarizer()
        manager = ContextManager(FakeTokenizer(), summarizer, settings())
        result = manager._summarize_tool_batch([{"id": "x", "tool": "read_file", "text": "abc " * 400}], "request")
        self.assertIn("x", result)
        self.assertGreater(len(summarizer.calls), 1)

    def test_batch_response_ids_and_exact_prompt_budget_checked(self):
        tokenizer = FakeTokenizer()
        summarizer = QwenSummarizer(tokenizer, output_budget=5000)
        items = [{"id": "2:0", "tool": "read_file", "text": "source"}]
        with patch.object(summarizer, "_complete", return_value='{"results":[{"id":"wrong","summary":"x"}]}'):
            with self.assertRaises(SummarizationError):
                summarizer.summarize_tools(items, "request")
        with patch.object(tokenizer, "count_request", return_value=5001), patch("backend.context_manager.summarizer.urlopen") as request:
            with self.assertRaises(SummaryInputTooLarge):
                summarizer.summarize_tools(items, "request")
            request.assert_not_called()
        self.assertEqual(summarizer.request_count, 0)


if __name__ == "__main__":
    unittest.main()
