import unittest
import re
import json
from unittest.mock import patch
from urllib.error import HTTPError
from io import BytesIO

from backend.context_manager import ContextConfig, ContextManager, ContextOverflowError
from backend.context_manager.summarizer import SummarizationError
from backend.context_manager.tokenizer import VllmTokenizer
from backend.tool_registry import TOOLS
from backend.main import SYSTEM_PROMPT


class FakeTokenizer:
    """Deterministic token counter for unit tests, not a production tokenizer."""
    def __init__(self):
        self.last_tools = None

    @staticmethod
    def _tokens(value):
        return len(re.findall(r"\w+|[^\w\s]", value, flags=re.UNICODE))

    def count_request(self, messages, tools=None, add_generation_prompt=True):
        self.last_tools = tools
        return self._tokens(__import__("json").dumps(messages, ensure_ascii=False)) + self._tokens(__import__("json").dumps(tools or [])) + int(add_generation_prompt)

    def count_text(self, text):
        return self._tokens(text)


class FakeSummarizer:
    def __init__(self, fail=False):
        self.fail = fail
        self.calls = []

    def summarize(self, text, focus="conversation history"):
        self.calls.append((text, focus))
        if self.fail:
            raise SummarizationError("mock summary failure")
        return "Objective: inspect Entropy. Decision: keep paths backend/main.py and frontend/src. Finding: tool history is available."

    def summarize_tools(self, items, focus):
        self.calls.append((items, focus))
        if self.fail:
            raise SummarizationError("mock summary failure")
        return {item["id"]: "Finding: backend/main.py contains the requested logic." for item in items}


def config(**overrides):
    values = dict(context_limit=5000, input_target=1400, output_reserve=200, safety_margin=100, summary_input_tokens=200, summary_output_tokens=30, tool_result_threshold=100, recent_tail_messages=0)
    values.update(overrides)
    return ContextConfig(**values)


class ContextManagerTests(unittest.TestCase):
    def test_vllm_tokenizer_counts_rendered_messages_and_tools(self):
        class Response:
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self): return b'{"count": 123, "tokens": []}'
        tokenizer = VllmTokenizer(base_url="http://inference.test", model="entropy-coder")
        with patch("backend.context_manager.tokenizer.urlopen", return_value=Response()) as open_request:
            self.assertEqual(tokenizer.count_request([{"role": "system", "content": "policy"}], tools=TOOLS), 123)
        request = open_request.call_args.args[0]
        self.assertEqual(request.full_url, "http://inference.test/tokenize")
        payload = json.loads(request.data)
        self.assertEqual(payload["model"], "entropy-coder")
        self.assertEqual(payload["tools"], TOOLS)
        self.assertEqual(payload["messages"][0]["role"], "system")

    def test_tokenizer_uses_conservative_counted_segments_when_prompt_exceeds_endpoint_limit(self):
        class Response:
            def __init__(self, count): self.count = count
            def __enter__(self): return self
            def __exit__(self, *_args): return False
            def read(self): return json.dumps({"count": self.count}).encode()

        def tokenize(request, timeout):
            payload = json.loads(request.data)
            text = " ".join(message.get("content", "") for message in payload["messages"])
            if len(text) > 80:
                raise HTTPError(request.full_url, 413, "token limit", {}, BytesIO(b"too many tokens"))
            return Response(len(re.findall(r"\w+|[^\w\s]", text)))

        tokenizer = VllmTokenizer(base_url="http://inference.test")
        with patch("backend.context_manager.tokenizer.urlopen", side_effect=tokenize):
            counted = tokenizer.count_request([{"role": "user", "content": "workspace detail " * 40}])
        self.assertGreater(counted, 0)
        self.assertEqual(tokenizer.last_count_mode, "segmented_upper_bound")

    def test_within_budget_preserves_messages_and_counts_system_and_tools(self):
        tokenizer = FakeTokenizer()
        manager = ContextManager(tokenizer=tokenizer, summarizer=FakeSummarizer(), config=config(input_target=3200), tools=TOOLS, system_prompt=SYSTEM_PROMPT)
        history = [{"role": "user", "content": "Short request"}]
        prepared = manager.prepare(history)
        self.assertEqual(prepared.messages[0]["role"], "system")
        self.assertEqual(prepared.messages[1:], history)
        self.assertIs(tokenizer.last_tools, TOOLS)
        self.assertLessEqual(prepared.input_tokens, prepared.input_budget)
        self.assertFalse(prepared.summarized)

    def test_recent_multimodal_user_message_preserves_image_blocks(self):
        image_blocks = [
            {"type": "text", "text": "What is in this image?"},
            {"type": "image_url", "image_url": {"url": "data:image/png;base64,synthetic-image"}},
        ]
        prepared = ContextManager(FakeTokenizer(), FakeSummarizer(), config(input_target=3200), [], SYSTEM_PROMPT).prepare([
            {"role": "user", "content": image_blocks},
        ])
        self.assertEqual(prepared.messages[1]["content"], image_blocks)

    def test_old_images_are_marked_and_not_forwarded_again(self):
        old_image = "data:image/png;base64,private-image-payload"
        history = [
            {"role": "user", "content": [{"type": "text", "text": "Describe this"}, {"type": "image_url", "image_url": {"url": old_image}}]},
            {"role": "assistant", "content": "It is a red square."},
            {"role": "user", "content": "Now explain the previous answer."},
        ]
        prepared = ContextManager(FakeTokenizer(), FakeSummarizer(), config(input_target=3200), [], SYSTEM_PROMPT).prepare(history)
        rendered = json.dumps(prepared.messages, ensure_ascii=False)
        self.assertNotIn(old_image, rendered)
        self.assertIn("visual content is not present", rendered)
        self.assertEqual(history[0]["content"][1]["image_url"]["url"], old_image)

    def test_older_history_is_summarized_and_recent_messages_stay_intact(self):
        history = [
            {"role": "user", "content": "old objective " * 45},
            {"role": "assistant", "content": "old findings " * 45},
            {"role": "user", "content": "Current request: inspect backend/main.py"},
        ]
        summarizer = FakeSummarizer()
        prepared = ContextManager(FakeTokenizer(), summarizer, config(input_target=1100), [], SYSTEM_PROMPT).prepare(history)
        self.assertGreater(prepared.original_input_tokens, prepared.input_budget)
        self.assertTrue(prepared.summarized)
        self.assertIn("Current request: inspect backend/main.py", [message["content"] for message in prepared.messages])
        self.assertTrue(any("Conversation context summary" in message.get("content", "") for message in prepared.messages if message["role"] == "system"))
        self.assertEqual(history[0]["content"], "old objective " * 45)
        self.assertLessEqual(prepared.input_tokens, prepared.input_budget)

    def test_tool_result_compaction_preserves_call_pairing_and_original(self):
        tool_result = "large-result " * 120
        history = [
            {"role": "user", "content": "Inspect a file"},
            {"role": "assistant", "content": "", "tool_calls": [{"id": "call-7", "type": "function", "function": {"name": "read_file", "arguments": json.dumps({"path": "backend/main.py"})}}]},
            {"role": "tool", "tool_call_id": "call-7", "content": tool_result},
        ]
        prepared = ContextManager(FakeTokenizer(), FakeSummarizer(), config(input_target=1200), [], SYSTEM_PROMPT).prepare(history)
        call = next(message for message in prepared.messages if message.get("tool_calls"))
        result = next(message for message in prepared.messages if message.get("role") == "tool")
        self.assertEqual(call["tool_calls"][0]["id"], result["tool_call_id"])
        self.assertNotEqual(result["content"], tool_result)
        self.assertIn("original result is retained", result["content"])
        self.assertEqual(history[-1]["content"], tool_result)
        self.assertEqual(prepared.compacted_tool_results, 1)

    def test_multiple_tool_rounds_keep_each_call_result_pair(self):
        history = [{"role": "user", "content": "Inspect this project"}]
        manager = ContextManager(FakeTokenizer(), FakeSummarizer(), config(input_target=1800), [], SYSTEM_PROMPT)
        for number in range(1, 4):
            call_id = f"round-{number}"
            history.extend([
                {"role": "assistant", "content": "", "tool_calls": [{"id": call_id, "type": "function", "function": {"name": "list_files", "arguments": "{}"}}]},
                {"role": "tool", "tool_call_id": call_id, "content": f"result {number}"},
            ])
            prepared = manager.prepare(history)
            assistant_calls = [call["id"] for message in prepared.messages for call in message.get("tool_calls", [])]
            tool_results = [message["tool_call_id"] for message in prepared.messages if message.get("role") == "tool"]
            self.assertEqual(assistant_calls, tool_results)

    def test_very_large_current_user_request_is_chunk_summarized_without_db_mutation(self):
        original = "Analyze this provided source document carefully. " + "architecture implementation details " * 200
        history = [{"role": "user", "content": original}]
        prepared = ContextManager(FakeTokenizer(), FakeSummarizer(), config(input_target=1200), [], SYSTEM_PROMPT).prepare(history)
        self.assertTrue(prepared.summarized)
        self.assertNotEqual(prepared.messages[-1]["content"], original)
        self.assertIn("original user request/document was too large", prepared.messages[-1]["content"].lower())
        self.assertEqual(history[0]["content"], original)
        self.assertLessEqual(prepared.input_tokens, prepared.input_budget)

    def test_summarization_failure_recovers_with_explicit_fallback_when_it_fits(self):
        history = [
            {"role": "user", "content": "Earlier goal: preserve architecture. " * 40},
            {"role": "assistant", "content": "Confirmed paths include backend/main.py. " * 40},
            {"role": "user", "content": "Current task"},
        ]
        prepared = ContextManager(FakeTokenizer(), FakeSummarizer(fail=True), config(input_target=1000), [], SYSTEM_PROMPT).prepare(history)
        summary = next(message["content"] for message in prepared.messages if message["role"] == "system")
        self.assertIn("summary is unavailable", summary.lower())
        self.assertLessEqual(prepared.input_tokens, prepared.input_budget)

    def test_overflow_is_reported_instead_of_sending_unfitted_request(self):
        history = [{"role": "user", "content": "x " * 2000}]
        manager = ContextManager(FakeTokenizer(), FakeSummarizer(fail=True), config(input_target=90), [], SYSTEM_PROMPT)
        with self.assertRaises(ContextOverflowError):
            manager.prepare(history)


if __name__ == "__main__":
    unittest.main()
