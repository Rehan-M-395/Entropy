"""Context-window settings for Entropy AI."""
from dataclasses import dataclass
import os


@dataclass(frozen=True)
class ContextConfig:
    context_limit: int = 32768
    input_target: int = 27000
    output_reserve: int = 3000
    safety_margin: int = 2768
    summary_input_tokens: int = 5000
    summary_output_tokens: int = 700
    tool_result_threshold: int = 900
    recent_tail_messages: int = 8

    @property
    def output_tokens(self) -> int:
        return max(1, min(self.output_reserve, self.context_limit - 1))

    @property
    def input_budget(self) -> int:
        safe_margin = min(self.safety_margin, max(0, self.context_limit - self.output_tokens - 1))
        return max(1, min(self.input_target, self.context_limit - self.output_tokens - safe_margin))

    @classmethod
    def from_env(cls):
        def integer(name, default, minimum=1):
            try:
                return max(minimum, int(os.environ.get(name, default)))
            except (TypeError, ValueError):
                return default
        return cls(
            context_limit=integer("ENTROPY_CONTEXT_LIMIT", 32768),
            input_target=integer("ENTROPY_CONTEXT_INPUT_BUDGET", 27000),
            output_reserve=integer("ENTROPY_CONTEXT_OUTPUT_RESERVE", 3000),
            safety_margin=integer("ENTROPY_CONTEXT_SAFETY_MARGIN", 2768),
            summary_input_tokens=integer("ENTROPY_SUMMARY_INPUT_TOKENS", 5000),
            summary_output_tokens=integer("ENTROPY_SUMMARY_OUTPUT_TOKENS", 700),
            tool_result_threshold=integer("ENTROPY_TOOL_RESULT_COMPACT_TOKENS", 900),
            recent_tail_messages=integer("ENTROPY_CONTEXT_RECENT_MESSAGES", 8),
        )
