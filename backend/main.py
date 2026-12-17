import asyncio
import json
import logging
import os
import re
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, field_validator
from dotenv import load_dotenv
if __package__:
    from . import conversations
    from .tool_registry import TOOLS, validate_tool_call
else:
    import conversations
    from tool_registry import TOOLS, validate_tool_call

load_dotenv(Path(__file__).with_name(".env"))

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")
tool_logger = logging.getLogger("entropy.tools")


def _safe_tool_arguments(arguments: dict) -> dict:
    safe = {}
    for key, value in arguments.items():
        if re.search(r"password|secret|token|credential|private.?key|api.?key", key, re.I):
            safe[key] = "[REDACTED]"
        elif isinstance(value, dict):
            safe[key] = _safe_tool_arguments(value)
        elif isinstance(value, list):
            safe[key] = ["[REDACTED]" if isinstance(item, str) and re.search(r"(^|[/\\])\.env(?:\.|$)|\.pem$|\.key$|id_rsa|id_ed25519|credentials", item, re.I) else item for item in value]
        elif isinstance(value, str) and re.search(r"(^|[/\\])\.env(?:\.|$)|\.pem$|\.key$|id_rsa|id_ed25519|credentials", value, re.I):
            safe[key] = "[REDACTED]"
        else:
            safe[key] = value
    return safe

app = FastAPI(title="Entropy AI Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "null"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.get("/")
def home():
    return {"message": "Entropy Backend Running"}

@app.get("/health")
def health():
    return {"status": "healthy"}


class ChatMessage(BaseModel):
    role: str
    content: str

    @field_validator("role")
    @classmethod
    def validate_role(cls, value):
        if value not in {"user", "assistant"}:
            raise ValueError("Only user and assistant messages are supported")
        return value


class ChatRequest(BaseModel):
    conversation_id: str
    message: str = Field(min_length=1, max_length=100000)


class RenameConversationRequest(BaseModel):
    title: str = Field(min_length=1, max_length=80)


class ToolResult(BaseModel):
    tool_call_id: str
    content: str


class ContinueChatRequest(BaseModel):
    conversation_id: str
    results: list[ToolResult]
    iteration: int = Field(ge=1, le=10)


@app.on_event("startup")
def initialize_conversation_database():
    conversations.initialize()


@app.post("/api/conversations")
def create_conversation():
    return conversations.create_conversation()


@app.get("/api/conversations")
def get_conversations():
    return conversations.list_conversations()


@app.get("/api/conversations/{conversation_id}")
def get_conversation(conversation_id: str):
    conversation = conversations.get_conversation(conversation_id)
    if conversation is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return conversation


@app.patch("/api/conversations/{conversation_id}")
def patch_conversation(conversation_id: str, body: RenameConversationRequest):
    title = body.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Conversation title cannot be blank")
    conversation = conversations.rename_conversation(conversation_id, title)
    if conversation is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return conversation


@app.delete("/api/conversations/{conversation_id}")
def remove_conversation(conversation_id: str):
    if not conversations.delete_conversation(conversation_id):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"deleted": True}


def _send_chat(messages: list[dict[str, str]]) -> dict:
    base_url = os.environ.get("INFERENCE_SERVER_URL", "http://127.0.0.1:8000").rstrip("/")
    payload = json.dumps({
        "model": "entropy-coder",
        "messages": messages,
        "temperature": 0.2,
        "max_tokens": 2048,
        "stream": False,
        "tools": TOOLS,
        "tool_choice": "auto",
    }).encode("utf-8")
    request = Request(
        f"{base_url}/v1/chat/completions", data=payload,
        headers={"Content-Type": "application/json"}, method="POST",
    )
    try:
        with urlopen(request, timeout=120) as response:
            result = json.loads(response.read())
    except HTTPError as error:
        detail = error.read(2000).decode("utf-8", errors="replace")
        raise HTTPException(status_code=502, detail=f"Inference server returned {error.code}: {detail}") from error
    except (URLError, TimeoutError, OSError) as error:
        raise HTTPException(status_code=502, detail=f"Could not reach the inference server: {error}") from error
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise HTTPException(status_code=502, detail="Inference server returned invalid JSON") from error
    try:
        message = result["choices"][0]["message"]
    except (KeyError, IndexError, TypeError) as error:
        raise HTTPException(status_code=502, detail="Inference server response did not contain a chat message") from error
    if not isinstance(message, dict) or (message.get("content") is not None and not isinstance(message["content"], str)):
        raise HTTPException(status_code=502, detail="Inference server returned an unsupported message format")
    return message


_conversation_locks: dict[str, asyncio.Lock] = {}


@app.post("/api/chat")
async def chat(body: ChatRequest):
    lock = _conversation_locks.setdefault(body.conversation_id, asyncio.Lock())
    async with lock:
        user_message = await asyncio.to_thread(conversations.append_user_message, body.conversation_id, body.message)
        if user_message is None:
            raise HTTPException(status_code=404, detail="Conversation not found")
        history = await asyncio.to_thread(conversations.model_history, body.conversation_id)
        started = time.perf_counter()
        try:
            result = await asyncio.to_thread(_send_chat, history or [])
        except HTTPException:
            tool_logger.exception("event=model_request_failed conversation_id=%s round=1", body.conversation_id)
            raise
        tool_logger.info("event=model_response conversation_id=%s round=1 duration_ms=%.2f has_tool_calls=%s", body.conversation_id, (time.perf_counter() - started) * 1000, bool(result.get("tool_calls")))
        return await _finish_model_turn(body.conversation_id, result, 0)


async def _finish_model_turn(conversation_id: str, result: dict, iteration: int):
        tool_calls = result.get("tool_calls") or []
        if tool_calls:
            round_number = iteration + 1
            if iteration >= 10:
                tool_logger.warning("event=round_limit conversation_id=%s round=%s requested_tool_count=%s", conversation_id, round_number, len(tool_calls))
                raise HTTPException(status_code=502, detail="Tool call limit reached. Please refine your request.")
            validated = []
            for call in tool_calls:
                try:
                    function = call["function"]
                    args = validate_tool_call(function["name"], function.get("arguments", "{}"))
                    validated.append({"id": call["id"], "type": "function", "function": {"name": function["name"], "arguments": json.dumps(args)}})
                except (KeyError, TypeError, ValueError, json.JSONDecodeError) as error:
                    call_id = call.get("id", "invalid") if isinstance(call, dict) else "invalid"
                    tool_logger.warning("event=tool_validation_failed conversation_id=%s round=%s call_id=%s error=%s", conversation_id, round_number, call_id, type(error).__name__)
                    validated.append({"id": call_id, "type": "function", "function": {"name": "invalid_tool", "arguments": "{}"}, "validation_error": str(error)})
            summaries = [{"call_id": call["id"], "tool": call["function"]["name"], "arguments": _safe_tool_arguments(json.loads(call["function"]["arguments"]))} for call in validated]
            tool_logger.info("event=round_requested conversation_id=%s round=%s tool_count=%s calls=%s", conversation_id, round_number, len(validated), json.dumps(summaries, separators=(",", ":")))
            await asyncio.to_thread(conversations.append_tool_call_message, conversation_id, validated)
            return {"status": "tool_calls", "tool_calls": validated, "iteration": iteration + 1}
        answer = result.get("content") or ""
        assistant_message = await asyncio.to_thread(conversations.append_assistant_message, conversation_id, answer)
        if assistant_message is None:
            raise HTTPException(status_code=404, detail="Conversation was deleted while generating a response")
        return {"status": "complete", "content": answer, "assistant_message": assistant_message}


@app.post("/api/chat/continue")
async def continue_chat(body: ContinueChatRequest):
    lock = _conversation_locks.setdefault(body.conversation_id, asyncio.Lock())
    async with lock:
        history = await asyncio.to_thread(conversations.model_history, body.conversation_id)
        if history is None:
            raise HTTPException(status_code=404, detail="Conversation not found")
        pending = next((item for item in reversed(history) if item.get("tool_calls")), None)
        if pending is None:
            raise HTTPException(status_code=409, detail="No pending tool calls for this conversation")
        expected = {call["id"] for call in pending["tool_calls"]}
        supplied = {result.tool_call_id for result in body.results}
        if expected != supplied:
            raise HTTPException(status_code=422, detail="Tool results do not match the pending calls")
        for result in body.results:
            await asyncio.to_thread(conversations.append_tool_result, body.conversation_id, result.tool_call_id, result.content[:200000])
        history = await asyncio.to_thread(conversations.model_history, body.conversation_id)
        started = time.perf_counter()
        try:
            model_result = await asyncio.to_thread(_send_chat, history or [])
        except HTTPException:
            tool_logger.exception("event=model_request_failed conversation_id=%s round=%s", body.conversation_id, body.iteration + 1)
            raise
        tool_logger.info("event=model_response conversation_id=%s round=%s duration_ms=%.2f has_tool_calls=%s", body.conversation_id, body.iteration + 1, (time.perf_counter() - started) * 1000, bool(model_result.get("tool_calls")))
        return await _finish_model_turn(body.conversation_id, model_result, body.iteration)
