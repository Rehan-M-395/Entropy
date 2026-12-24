"""Exact request token counts via the serving vLLM tokenizer and chat template."""
import json
import os
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


class TokenizerUnavailable(RuntimeError):
    def __init__(self, message, *, status_code=None, response_text=""):
        super().__init__(message)
        self.status_code = status_code
        self.response_text = response_text

    @property
    def request_too_large(self):
        return self.status_code == 413 or (self.status_code == 400 and bool(re.search(r"max.?token|too many tokens|tokenize.*limit|exceed.*token", self.response_text, re.I)))


class VllmTokenizer:
    def __init__(self, base_url=None, model=None, timeout=60):
        self.base_url = (base_url or os.environ.get("INFERENCE_SERVER_URL", "http://127.0.0.1:8000")).rstrip("/")
        self.model = model or os.environ.get("ENTROPY_MODEL_NAME", "entropy-coder")
        self.timeout = timeout
        self.last_count_mode = "exact"

    def count_request(self, messages, tools=None, add_generation_prompt=True):
        self.last_count_mode = "exact"
        body = {"model": self.model, "messages": messages, "add_generation_prompt": add_generation_prompt}
        if tools:
            body["tools"] = tools
        try:
            return self._post_count(body)
        except TokenizerUnavailable as error:
            if not error.request_too_large:
                raise
            self.last_count_mode = "segmented_upper_bound"
            count = self._count_segments(messages)
            if tools:
                count += self._post_count({"model": self.model, "messages": [{"role": "user", "content": ""}], "tools": tools, "add_generation_prompt": False})
            # Per-message rendering duplicates framing and adds a conservative allowance.
            return count + 16 * (len(messages) + (1 if tools else 0))

    def _post_count(self, body):
        request = Request(
            f"{self.base_url}/tokenize",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urlopen(request, timeout=self.timeout) as response:
                result = json.loads(response.read())
        except HTTPError as error:
            response_text = error.read(2000).decode("utf-8", errors="replace")
            raise TokenizerUnavailable(f"vLLM tokenizer endpoint returned HTTP {error.code}", status_code=error.code, response_text=response_text) from error
        except (URLError, TimeoutError, OSError, json.JSONDecodeError) as error:
            raise TokenizerUnavailable(f"vLLM tokenizer endpoint failed: {type(error).__name__}") from error
        count = result.get("count")
        if isinstance(count, int) and count >= 0:
            return count
        tokens = result.get("tokens")
        if isinstance(tokens, list):
            return len(tokens)
        raise TokenizerUnavailable("vLLM tokenizer response did not include a token count")

    def _count_segments(self, messages):
        total = 0
        for message in messages:
            body = {"model": self.model, "messages": [message], "add_generation_prompt": False}
            try:
                total += self._post_count(body)
            except TokenizerUnavailable as error:
                if not error.request_too_large or not isinstance(message.get("content"), str) or len(message["content"]) < 2:
                    raise
                text = message["content"]
                midpoint = len(text) // 2
                while midpoint < len(text) and text[midpoint].isspace():
                    midpoint += 1
                if midpoint >= len(text):
                    midpoint = len(text) // 2
                left, right = text[:midpoint], text[midpoint:]
                total += self._count_segments([{**message, "content": left}, {**message, "content": right}])
        return total

    def count_text(self, text):
        return self.count_request([{"role": "user", "content": text}], tools=None, add_generation_prompt=False)
