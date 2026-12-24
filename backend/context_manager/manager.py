"""Request-scoped context budgeting; SQLite history is never modified here."""
from dataclasses import dataclass
import json
import logging
import hashlib
import threading
import time
from collections import OrderedDict

from .compaction import compact_known_result
from .config import ContextConfig
from .summarizer import QwenSummarizer, SummarizationError, SummaryInputTooLarge
from .tokenizer import TokenizerUnavailable, VllmTokenizer

logger = logging.getLogger("entropy.tools")


class SummaryCache:
    """Bounded process-local cache; only successful summaries are stored."""
    def __init__(self, capacity=128, ttl=900):
        self.capacity, self.ttl = capacity, ttl
        self.entries = OrderedDict()
        self.lock = threading.Lock()

    def get(self, key):
        with self.lock:
            entry = self.entries.get(key)
            if entry is None:
                return None
            expires, value = entry
            if expires <= time.monotonic():
                del self.entries[key]
                return None
            self.entries.move_to_end(key)
            return value

    def put(self, key, value):
        with self.lock:
            self.entries[key] = (time.monotonic() + self.ttl, value)
            self.entries.move_to_end(key)
            while len(self.entries) > self.capacity:
                self.entries.popitem(last=False)


_summary_cache = SummaryCache()


class ContextOverflowError(RuntimeError):
    """The request could not be safely fitted without losing current-turn intent."""


@dataclass
class PreparedContext:
    messages: list[dict]
    input_tokens: int
    input_budget: int
    messages_before: int
    messages_after: int
    summarized: bool
    compacted_tool_results: int
    original_input_tokens: int


class ContextManager:
    def __init__(self, tokenizer=None, summarizer=None, config=None, tools=None, system_prompt="", cache_namespace=None, summary_cache=None):
        self.config = config or ContextConfig.from_env()
        self.tokenizer = tokenizer or VllmTokenizer()
        self.summarizer = summarizer or QwenSummarizer(
            self.tokenizer,
            max_output_tokens=self.config.summary_output_tokens,
            output_budget=self.config.summary_input_tokens,
        )
        self.tools = tools or []
        self.system_prompt = system_prompt
        self.cache_namespace = cache_namespace
        self.summary_cache = summary_cache if summary_cache is not None else _summary_cache
        self.timings = {}
        self.cache_hits = 0
        self.text_counts = {}

    def _timed(self, stage, function, *args, **kwargs):
        started = time.perf_counter()
        try:
            return function(*args, **kwargs)
        finally:
            elapsed = (time.perf_counter() - started) * 1000
            total, count = self.timings.get(stage, (0, 0))
            self.timings[stage] = (total + elapsed, count + 1)

    def _cached_summary(self, kind, value, function, *args):
        if not self.cache_namespace:
            return function(*args)
        identity = (
            "summary-v1", self.cache_namespace, kind, value, repr(self.config),
            getattr(self.summarizer, "base_url", None),
            getattr(self.summarizer, "model", None),
            getattr(self.summarizer, "max_output_tokens", None),
            getattr(self.summarizer, "output_budget", None),
        )
        key = hashlib.sha256(json.dumps(identity, ensure_ascii=False, sort_keys=True).encode()).digest()
        cached = self.summary_cache.get(key)
        if cached is not None:
            self.cache_hits += 1
            return cached
        result = function(*args)
        if result:
            self.summary_cache.put(key, result)
        return result

    def _summarize_piece(self, text, focus):
        return self._cached_summary("piece", [focus, text], self.summarizer.summarize, text, focus)

    def _model_messages(self, history, summary=None):
        system = self.system_prompt
        if summary:
            system += "\n\nConversation context summary (older history; original remains stored):\n" + summary
        return [{"role": "system", "content": system}, *(dict(message) for message in history if message.get("role") != "system")]

    @staticmethod
    def _summary_safe_message(message):
        """Keep text from archived multimodal turns without forwarding image bytes to a text summarizer."""
        content = message.get("content")
        if not isinstance(content, list):
            return dict(message)
        text_parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str):
                text_parts.append(block["text"])
            elif isinstance(block, dict) and block.get("type") in {"image_url", "input_image"}:
                text_parts.append("[An image was attached to this older message; its visual content is not present in this summary.]")
        return {**message, "content": "\n".join(text_parts)}

    @staticmethod
    def _plain_text(content):
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            return "\n".join(block.get("text", "") for block in content if isinstance(block, dict) and block.get("type") == "text" and isinstance(block.get("text"), str))
        return ""

    def _count(self, messages):
        try:
            return self._timed("token_count", self.tokenizer.count_request, messages, tools=self.tools)
        except TokenizerUnavailable as error:
            raise ContextOverflowError("Could not count the request with the serving model tokenizer") from error

    def _count_text(self, text):
        key = hashlib.sha256(text.encode()).digest()
        if key in self.text_counts:
            return self.text_counts[key]
        counter = getattr(self.tokenizer, "count_text", None)
        try:
            if counter:
                count = self._timed("token_count", counter, text)
            else:
                count = self._timed("token_count", self.tokenizer.count_request, [{"role": "user", "content": text}], tools=None, add_generation_prompt=False)
            self.text_counts[key] = count
            return count
        except TokenizerUnavailable as error:
            raise ContextOverflowError("Could not count text with the serving model tokenizer") from error

    def _split_by_tokens(self, text, limit):
        """Choose approximate boundaries, then measure each chunk with vLLM."""
        if not text:
            return []
        total = self._count_text(text)
        if total <= limit:
            return [text]
        chunks, start = [], 0
        chars_per_token = len(text) / max(1, total)
        while start < len(text):
            length = min(len(text) - start, max(1, int(limit * chars_per_token * 0.95)))
            while True:
                candidate = text[start:start + length]
                measured = self._count_text(candidate)
                if measured <= limit:
                    break
                if length <= 1:
                    raise ContextOverflowError("A single input token could not fit the summarization budget")
                length = max(1, min(length - 1, int(length * limit / measured * 0.9)))
            end = start + length
            if end < len(text):
                boundary = max(text.rfind("\n", start, end), text.rfind(" ", start, end))
                if boundary > start + length // 2:
                    shorter = text[start:boundary + 1]
                    if self._count_text(shorter) <= limit:
                        end = boundary + 1
            chunks.append(text[start:end])
            start = end
        return chunks

    def _summarize_large_text(self, text, focus, target_tokens):
        return self._cached_summary("large", [text, focus, target_tokens], self._summarize_large_text_uncached, text, focus, target_tokens)

    def _summarize_large_text_uncached(self, text, focus, target_tokens):
        chunk_budget = max(1, int(self.config.summary_input_tokens * 0.7))
        pieces = self._split_by_tokens(text, chunk_budget)
        summaries = [self._summarize_piece(piece, focus) for piece in pieces]
        combined = "\n".join(summaries)
        # Compress the intermediate notes in bounded passes until they are small enough.
        passes = 0
        while self._count_text(combined) > target_tokens:
            passes += 1
            if passes > 4:
                raise SummarizationError("Intermediate summary did not fit its token target")
            smaller = self._split_by_tokens(combined, chunk_budget)
            next_summaries = [self._summarize_piece(piece, f"intermediate findings from {focus}") for piece in smaller]
            next_combined = "\n".join(next_summaries)
            if next_combined == combined:
                raise SummarizationError("Summarizer did not reduce context")
            combined = next_combined
        return combined

    def _archive_boundary(self, history):
        # Keep recent messages plus the latest user request and all dependent tool messages.
        latest_user = max((index for index, item in enumerate(history) if item.get("role") == "user"), default=0)
        boundary = max(0, latest_user - self.config.recent_tail_messages)
        while boundary > 0:
            item = history[boundary]
            if item.get("role") == "tool":
                boundary -= 1
                continue
            if item.get("tool_calls"):
                boundary = max(0, boundary - 1)
            break
        return boundary

    def _history_chunks(self, archived):
        chunks, current = [], []
        for message in archived:
            candidate = current + [message]
            chunk_budget = max(1, int(self.config.summary_input_tokens * 0.7))
            if self._count_text(json.dumps(candidate, ensure_ascii=False)) <= chunk_budget:
                current = candidate
                continue
            if current:
                chunks.append(current)
                current = []
            content = message.get("content") or ""
            shell = {key: value for key, value in message.items() if key != "content"}
            if self._count_text(json.dumps(message, ensure_ascii=False)) <= chunk_budget:
                current = [message]
                continue
            fragments = self._split_by_tokens(content, max(1, chunk_budget - 50))
            for fragment in fragments:
                chunks.append([{**shell, "content": fragment}])
        if current:
            chunks.append(current)
        return chunks

    def _fallback_summary(self, archived):
        # Explicit fallback: retain recent complete user/assistant text only if it fits.
        lines = ["Older conversation summary is unavailable; details below are retained excerpts, not a complete record."]
        for item in reversed(archived):
            if item.get("role") not in {"user", "assistant"} or item.get("tool_calls"):
                continue
            content = item.get("content") or ""
            candidate = f"{item['role']}: {content}"
            if self._count_text("\n".join(lines + [candidate])) <= self.config.summary_input_tokens:
                lines.append(candidate)
        return "\n".join(lines)

    def _summarize_history(self, archived):
        if not archived:
            return ""
        try:
            return self._cached_summary("history", archived, self._summarize_history_uncached, archived)
        except (SummarizationError, TokenizerUnavailable, ContextOverflowError) as error:
            logger.warning("event=context_summary_fallback error=%s", type(error).__name__)
            return self._fallback_summary(archived)

    def _summarize_history_uncached(self, archived):
        summaries = []
        for chunk in self._history_chunks(archived):
            text = json.dumps(chunk, ensure_ascii=False)
            summaries.append(self._summarize_piece(text, "older conversation history"))
        result = "\n".join(summaries)
        if self._count_text(result) > self.config.summary_input_tokens:
            result = self._summarize_large_text(result, "combined conversation summaries", self.config.summary_input_tokens)
        return result

    def _summarize_tool_batch(self, items, focus, depth=0):
        """Split only if the fully rendered summary prompt exceeds its budget."""
        try:
            return self._cached_summary(
                "tool-batch", [focus, items], self.summarizer.summarize_tools, items, focus
            )
        except SummaryInputTooLarge:
            if len(items) > 1:
                midpoint = len(items) // 2
                return {**self._summarize_tool_batch(items[:midpoint], focus, depth),
                        **self._summarize_tool_batch(items[midpoint:], focus, depth)}
            item = items[0]
            if depth >= 4 or len(item["text"]) < 2:
                raise
            limit = max(1, self._count_text(item["text"]) // 2)
            pieces = self._split_by_tokens(item["text"], limit)
            if len(pieces) < 2:
                raise
            summaries = []
            for index, piece in enumerate(pieces):
                part = {**item, "id": f"{item['id']}~{index}", "text": piece}
                summaries.append(self._summarize_tool_batch([part], focus, depth + 1)[part["id"]])
            return {item["id"]: "\n".join(summaries)}

    def _tool_batches(self, items):
        # Leave room for the system prompt, request excerpt and JSON framing.
        budget = max(1, int(self.config.summary_input_tokens * 0.60))
        max_items = max(1, min(8, self.config.summary_output_tokens // 100))
        batch = []
        for item in items:
            candidate = [*batch, item]
            if batch and (len(candidate) > max_items or self._count_text(json.dumps(candidate, ensure_ascii=False)) > budget):
                yield batch
                batch = []
            batch.append(item)
        if batch:
            yield batch

    def _compact_tools(self, active):
        # Tool IDs and assistant call messages are never changed.
        calls = {call.get("id"): call.get("function", {})
                 for message in active for call in message.get("tool_calls", [])}
        user = next((self._plain_text(m.get("content")) for m in reversed(active) if m.get("role") == "user"), "")
        focus = user[:1000]
        pending, originals, pieces_by_index = [], {}, {}
        deterministic = 0
        before_requests = getattr(self.summarizer, "request_count", 0)
        before_ms = getattr(self.summarizer, "inference_ms", 0.0)
        for index, message in enumerate(active):
            if message.get("role") != "tool":
                continue
            original = message.get("content") or ""
            if self._count_text(original) <= self.config.tool_result_threshold:
                continue
            function = calls.get(message.get("tool_call_id"), {})
            name = function.get("name", "unknown")
            try:
                arguments = json.loads(function.get("arguments", "{}"))
            except (TypeError, ValueError):
                arguments = {}
            compacted = compact_known_result(original, name, focus, self.config.tool_result_threshold, self._count_text)
            if compacted is not None:
                message["content"] = compacted
                deterministic += 1
                continue
            originals[index] = (message, original)
            pieces = self._split_by_tokens(original, max(1, int(self.config.summary_input_tokens * 0.55)))
            pieces_by_index[index] = []
            for part, piece in enumerate(pieces):
                identifier = f"{index}:{part}"
                pieces_by_index[index].append(identifier)
                pending.append({"id": identifier, "tool": name, "arguments": arguments, "text": piece})

        summaries = {}
        for batch in self._tool_batches(pending):
            try:
                summaries.update(self._summarize_tool_batch(batch, focus))
            except (SummarizationError, TokenizerUnavailable, ContextOverflowError) as error:
                # Keep originals for any incomplete result. Final token enforcement
                # decides whether the request can proceed safely.
                logger.warning("event=tool_batch_summary_failed item_count=%s error=%s", len(batch), type(error).__name__)

        summarized = 0
        for index, identifiers in pieces_by_index.items():
            message, original = originals[index]
            if not identifiers or not all(identifier in summaries for identifier in identifiers):
                continue
            text = "\n".join(summaries[identifier] for identifier in identifiers)
            replacement = ("Tool result summary (original result is retained in conversation history; "
                           "reread source for exact text):\n" + text)
            if self._count_text(replacement) < self._count_text(original):
                message["content"] = replacement
                summarized += 1
        requests = getattr(self.summarizer, "request_count", 0) - before_requests
        inference_ms = getattr(self.summarizer, "inference_ms", 0.0) - before_ms
        logger.info("event=tool_compaction_summary deterministic_results=%s summarized_results=%s requested_results=%s summary_requests=%s summary_inference_ms=%.2f",
                    deterministic, summarized, len(originals), requests, inference_ms)
        return deterministic + summarized

    def prepare(self, history):
        self.timings = {}
        self.cache_hits = 0
        self.text_counts = {}
        started = time.perf_counter()
        status = "success"
        try:
            return self._prepare(history)
        except Exception:
            status = "failure"
            raise
        finally:
            stages = ("token_count", "history_selection", "conversation_summary", "tool_compaction", "final_preparation")
            fields = " ".join(f"{stage}_ms={self.timings.get(stage, (0, 0))[0]:.2f} {stage}_count={self.timings.get(stage, (0, 0))[1]}" for stage in stages)
            logger.info("event=context_timing status=%s total_ms=%.2f summary_cache_hits=%s %s", status, (time.perf_counter() - started) * 1000, self.cache_hits, fields)

    def _prepare(self, history):
        input_budget = self.config.input_budget
        messages_before = len(history)
        archive_boundary = self._archive_boundary(history)
        history = [self._summary_safe_message(item) if index < archive_boundary else dict(item) for index, item in enumerate(history)]
        try:
            full_messages = self._model_messages(history)
            original_tokens = self._count(full_messages)
        except TokenizerUnavailable as error:
            raise ContextOverflowError("Could not count the request with the serving model tokenizer; refusing to send an unmeasured prompt") from error

        if original_tokens <= input_budget:
            logger.info("event=context_budget input_tokens=%s available_budget=%s messages_before=%s messages_after=%s summarized=false compacted_tool_results=0 final_tokens=%s overflow_prevented=false", original_tokens, input_budget, messages_before, messages_before, original_tokens)
            return self._timed("final_preparation", PreparedContext, full_messages, original_tokens, input_budget, messages_before, messages_before, False, 0, original_tokens)

        boundary = self._timed("history_selection", self._archive_boundary, history)
        archived, active = [self._summary_safe_message(item) for item in history[:boundary]], [dict(item) for item in history[boundary:]]
        compacted = self._timed("tool_compaction", self._compact_tools, active)

        summary = self._timed("conversation_summary", self._summarize_history, archived)
        return self._timed("final_preparation", self._finalize, active, summary, input_budget, messages_before, original_tokens, compacted)

    def _finalize(self, active, summary, input_budget, messages_before, original_tokens, compacted):
        messages = self._model_messages([*active], summary=summary)
        try:
            final_tokens = self._count(messages)
        except TokenizerUnavailable as error:
            raise ContextOverflowError("Could not recount the optimized request with the serving tokenizer") from error

        # Large current-turn user input is summarized in bounded token-counted chunks, never silently cut.
        user_index = next((index for index in range(len(messages) - 1, 0, -1) if messages[index].get("role") == "user"), None)
        current_content = messages[user_index].get("content") if user_index is not None else ""
        if (final_tokens > input_budget and user_index is not None and isinstance(current_content, str)
                and self._count_text(current_content) > self.config.summary_input_tokens):
            user_text = messages[user_index].get("content") or ""
            prefix = messages[:user_index]
            suffix = messages[user_index + 1:]
            fixed_tokens = self._count([*prefix, {"role": "user", "content": ""}, *suffix])
            available_for_summary = max(1, input_budget - fixed_tokens - 200)
            try:
                condensed = self._summarize_large_text(user_text, "the current user request and any supplied document", min(available_for_summary, self.config.summary_input_tokens))
                messages[user_index] = {**messages[user_index], "content": "The original user request/document was too large to include verbatim. The following is a chunk-based summary; refer to SQLite only through the backend and use workspace tools to reread source files when needed.\n" + condensed}
                if user_index - 1 < len(active):
                    active[user_index - 1] = messages[user_index]
                final_tokens = self._count(messages)
            except (SummarizationError, TokenizerUnavailable, ContextOverflowError) as error:
                logger.warning("event=current_input_summary_failed error=%s", type(error).__name__)

        if final_tokens > input_budget and summary:
            try:
                summary_tokens = self._count_text(summary)
                non_summary_tokens = max(0, final_tokens - summary_tokens - 32)
                summary_target = input_budget - non_summary_tokens
                if 0 < summary_target < summary_tokens:
                    summary = self._summarize_large_text(summary, "the previous-history summary", summary_target)
                    messages = self._model_messages(active, summary=summary)
                    final_tokens = self._count(messages)
            except (SummarizationError, TokenizerUnavailable, ContextOverflowError) as error:
                logger.warning("event=history_summary_reduction_failed error=%s", type(error).__name__)

        if final_tokens > input_budget:
            logger.error("event=context_overflow_prevented input_tokens=%s available_budget=%s", final_tokens, input_budget)
            raise ContextOverflowError(f"This request still needs {final_tokens} input tokens after context optimization; the safe budget is {input_budget}. Narrow the current request or split the supplied document into smaller parts.")

        logger.info("event=context_budget input_tokens=%s available_budget=%s messages_before=%s messages_after=%s summarized=true compacted_tool_results=%s final_tokens=%s overflow_prevented=true", original_tokens, input_budget, messages_before, len(messages), compacted, final_tokens)
        return PreparedContext(messages, final_tokens, input_budget, messages_before, len(messages), True, compacted, original_tokens)
