
import json
from urllib.request import Request, urlopen

from main import SYSTEM_PROMPT
from tool_registry import TOOLS


API_URL = "http://localhost:8000/v1/chat/completions"

payload = {
    "model": "entropy-coder",
    "messages": [
        {
            "role": "system",
            "content": "You are a coding assistant. Use multiple independent tool calls in one response whenever possible."
        },
        {
            "role": "user",
            "content": "Search for FastAPI inside backend."
        },
        {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": "call_previous",
                    "type": "function",
                    "function": {
                        "name": "search_code",
                        "arguments": '{"query":"FastAPI","path":"backend"}'
                    }
                }
            ]
        },
        {
            "role": "tool",
            "tool_call_id": "call_previous",
            "content": "Found FastAPI initialization in backend/main.py."
        },
        {
            "role": "user",
            "content": (
                "Now perform THREE independent searches in parallel:\n"
                "1. Search ChatPanel inside frontend/src/components.\n"
                "2. Search ContextManager inside backend.\n"
                "3. Search for database connection initialization inside backend.\n"
                "Use search_code for all three. Return all calls together."
            )
        }
    ],
    "tools": TOOLS,
    "tool_choice": "auto",
    "parallel_tool_calls": True,
    "temperature": 0,
    "max_tokens": 2048,
    "stream": False
}

request = Request(
    API_URL,
    data=json.dumps(payload).encode("utf-8"),
    headers={"Content-Type": "application/json"},
    method="POST"
)

try:
    with urlopen(request, timeout=120) as response:
        result = json.loads(response.read().decode("utf-8"))

    message = result["choices"][0]["message"]
    tool_calls = message.get("tool_calls", [])

    print("\n========== TEST RESULT ==========")
    print("TOOL COUNT:", len(tool_calls))

    for index, call in enumerate(tool_calls, 1):
        function = call["function"]

        print(f"\nTool {index}:")
        print("Name:", function["name"])
        print("Arguments:", function["arguments"])

    if not tool_calls:
        print("\nAssistant response:")
        print(message.get("content"))

    print("\n=================================")

except Exception as error:
    print("TEST FAILED:", error)
