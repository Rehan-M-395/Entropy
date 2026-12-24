import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

from backend import main
from backend.context_manager.summarizer import QwenSummarizer
from backend.context_manager.tokenizer import VllmTokenizer


class Response:
    def __init__(self, body):
        self.body = body

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def read(self):
        return self.body


class ModelConfigurationTests(unittest.TestCase):
    def test_main_chat_uses_configured_model_for_normal_and_final_only_requests(self):
        prepared = SimpleNamespace(messages=[{"role": "system", "content": "instructions"}])
        response = Response(b'{"choices":[{"message":{"content":"answer"}}]}')
        with patch.dict(os.environ, {
            "INFERENCE_SERVER_URL": "http://127.0.0.1:8002",
            "ENTROPY_MODEL_NAME": "entropy-qwen4",
        }, clear=True), patch.object(main, "ContextManager") as manager, patch.object(
            main, "urlopen", return_value=response
        ) as open_request:
            manager.return_value.prepare.return_value = prepared
            main._send_chat([], conversation_id="qwen4")
            normal_payload = json.loads(open_request.call_args.args[0].data)
            self.assertEqual(open_request.call_args.args[0].full_url,
                             "http://127.0.0.1:8002/v1/chat/completions")
            self.assertEqual(normal_payload["model"], "entropy-qwen4")
            self.assertEqual(normal_payload["tools"], main.TOOLS)
            self.assertEqual(normal_payload["tool_choice"], "auto")
            self.assertEqual(normal_payload["parallel_tool_calls"], True)

            main._send_chat([], conversation_id="qwen4", final_only=True)
            final_payload = json.loads(open_request.call_args.args[0].data)
            self.assertEqual(final_payload["model"], "entropy-qwen4")
            self.assertNotIn("tools", final_payload)

    def test_main_chat_keeps_qwen3_default_when_model_is_unset(self):
        prepared = SimpleNamespace(messages=[{"role": "system", "content": "instructions"}])
        response = Response(b'{"choices":[{"message":{"content":"answer"}}]}')
        with patch.dict(os.environ, {}, clear=True), patch.object(main, "ContextManager") as manager, patch.object(
            main, "urlopen", return_value=response
        ) as open_request:
            manager.return_value.prepare.return_value = prepared
            main._send_chat([])
        self.assertEqual(json.loads(open_request.call_args.args[0].data)["model"], "entropy-coder")

    def test_tokenizer_uses_configured_url_and_model_in_mocked_request(self):
        with patch.dict(os.environ, {
            "INFERENCE_SERVER_URL": "http://127.0.0.1:8002",
            "ENTROPY_MODEL_NAME": "entropy-qwen4",
        }, clear=True), patch(
            "backend.context_manager.tokenizer.urlopen", return_value=Response(b'{"count":7}')
        ) as open_request:
            tokenizer = VllmTokenizer()
            self.assertEqual(tokenizer.count_request([{"role": "user", "content": "hello"}]), 7)
        request = open_request.call_args.args[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:8002/tokenize")
        self.assertEqual(json.loads(request.data)["model"], "entropy-qwen4")

    def test_summarizer_uses_configured_url_and_model_in_mocked_request(self):
        tokenizer = SimpleNamespace(count_request=lambda _messages, **_kwargs: 1)
        response = Response(b'{"choices":[{"message":{"content":"summary"}}]}')
        with patch.dict(os.environ, {
            "INFERENCE_SERVER_URL": "http://127.0.0.1:8002",
            "ENTROPY_MODEL_NAME": "entropy-qwen4",
        }, clear=True), patch(
            "backend.context_manager.summarizer.urlopen", return_value=response
        ) as open_request:
            summarizer = QwenSummarizer(tokenizer)
            self.assertEqual(summarizer.summarize("some history"), "summary")
        request = open_request.call_args.args[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:8002/v1/chat/completions")
        self.assertEqual(json.loads(request.data)["model"], "entropy-qwen4")


if __name__ == "__main__":
    unittest.main()
