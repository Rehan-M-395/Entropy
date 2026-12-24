from __future__ import annotations

import asyncio
import base64
import binascii
import io
import json
import logging
import os
import re
import time
import warnings
from uuid import UUID
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from fastapi import FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, field_validator, model_validator
from dotenv import load_dotenv
if __package__:
    from .context_manager import ContextConfig, ContextManager, ContextOverflowError
else:
    from context_manager import ContextConfig, ContextManager, ContextOverflowError
if __package__:
    from . import conversations
    from .tool_registry import TOOLS, validate_tool_call
else:
    import conversations
    from tool_registry import TOOLS, validate_tool_call

load_dotenv(Path(__file__).with_name(".env"))

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO").upper(), format="%(asctime)s %(levelname)s %(name)s %(message)s")
tool_logger = logging.getLogger("entropy.tools")


SYSTEM_PROMPT = """You are Entropy AI, a workspace coding assistant.

TOOL PLANNING RULES:

1. Before calling tools, identify the evidence needed to answer each part of the request.
2. Group independent operations and request parallel tool calls together in one tool-call response.
3. Use sequential calls only when a later operation depends on results from an earlier call.
4. Reuse information and file contents already available in conversation history; never repeat a successful search without a specific evidence gap.
5. Inspect previous tool results before requesting more tools, and correct it before retrying an invalid tool call.
6. Never invent paths or filenames. Use paths returned by workspace tools.
7. Use search_code to locate implementations and read_file to inspect source. A search_code path must be a directory; use read_file for a specific file.
8. After each batch, assess whether the collected evidence is sufficient and state what exact evidence is still missing before another round.
9. Avoid repeating searches; prefer targeted searches over broad or near-duplicate searches.
10. Stop using tools once the requested answer is supported by sufficient evidence.
11. Create or edit workspace files only when the user explicitly requests a file change. A request to inspect, review, explain, or suggest a fix is not permission to write.
12. Use create_file only for a new path and edit_file only for an existing file. Never use create_file to replace an existing file.
13. A write tool returns a proposal unless its result explicitly says it was applied. A pending proposal is not on disk; never claim it was applied or rely on it for later tools.
14. If a later write depends on a pending proposal, stop and explain that the user must approve it first. Continue dependent work only after a tool result confirms the earlier change was applied.

INVESTIGATION WORKFLOW:

15. Start by identifying the independent parts of the user's request. Search for each part in parallel using search_code whenever possible.
16. After receiving search results, inspect them before making another tool call. Identify the most relevant source files for each requested part.
17. Read relevant known source files in parallel using read_file. Do not read entire directories or unrelated files.
18. Treat search results as file-location evidence, not proof of how an implementation works. Base explanations on source code read through read_file.
19. If search results already identify a relevant implementation, do not perform broader searches for the same concept.
20. If a search returns too many matches, use file_pattern or a more specific query instead of repeating broad searches.
21. Reuse previously retrieved file contents. If a file has already been read and its contents are available, do not read it again.
22. Before every new tool round, identify the exact missing evidence and why existing results are insufficient.
23. Prefer completing the investigation in as few tool rounds as possible without sacrificing accuracy.
24. run_command creates a command proposal. Treat status=pending as not executed; do not claim it ran or succeeded.
25. Use commands only when they materially help the user's explicitly requested task. Never use run_command to modify files unless the user explicitly authorized that change.
26. Commands run in a workspace-relative directory and may require approval. Do not evade approval or retry a rejected command.
27. Do not batch dependent commands. After approval, use the returned process_id to poll get_terminal_output for long-running commands; report only status and output actually returned.
28. Use stop_command only for a process_id created by an approved command. Never invent a process_id.

IMPORTANT:
- Do not restart an investigation from scratch after receiving tool results.
- Do not ask the user to provide files that workspace tools can access.
- Never invent code, paths, or inspection results.
- Give a clear answer based on actual tool results.

IMAGE INPUT:
- You may receive user messages containing image inputs alongside text. Inspect supplied images before answering questions about their visual content.
- Describe direct visual observations separately from assumptions; ask for a clearer image when important details cannot be read.
- Treat screenshots and design images as visual references when the user requests implementation.
- Never claim to have viewed an image unless an image was included in the current model context.
- An older image may be omitted from context after it falls outside the recent conversation window. If it is not present, say so and ask the user to attach it again.
"""


FINAL_ONLY_PROMPT = """The tool round limit has been reached. Do not request tools. Answer using only the conversation and completed tool results. Explain the useful findings, what was completed, and what remains unverified. Clearly label the answer as partial if the request is unfinished."""

def _max_tool_rounds():
    try:
        return max(1, int(os.environ.get("ENTROPY_MAX_TOOL_ROUNDS", "10")))
    except ValueError:
        return 10


def _build_model_messages(history: list[dict]) -> list[dict]:
    """Add one request-scoped instruction message without persisting it to SQLite."""
    return [{"role": "system", "content": SYSTEM_PROMPT}, *(message for message in history if message.get("role") != "system")]


def _safe_tool_arguments(arguments: dict) -> dict:
    safe = {}
    for key, value in arguments.items():
        if re.search(r"password|secret|token|credential|private.?key|api.?key|^content$|^command$", key, re.I):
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


MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_TOTAL_IMAGE_BYTES = 15 * 1024 * 1024
MAX_IMAGE_DIMENSION = 8192
MAX_IMAGE_PIXELS = 12_000_000
IMAGE_FORMATS = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP"}


def _validated_image(attachment: ImageAttachmentInput) -> tuple[bytes, str]:
    if attachment.media_type not in IMAGE_FORMATS:
        raise HTTPException(status_code=422, detail="Supported images are PNG, JPG, JPEG, and WEBP")
    try:
        raw = base64.b64decode(attachment.data, validate=True)
    except (binascii.Error, ValueError) as error:
        raise HTTPException(status_code=422, detail=f"Image {attachment.filename} is not valid base64 data") from error
    if not raw or len(raw) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail=f"Each image must be between 1 byte and {MAX_IMAGE_BYTES // (1024 * 1024)} MB")
    try:
        from PIL import Image
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(raw)) as image:
                if image.format != IMAGE_FORMATS[attachment.media_type]:
                    raise HTTPException(status_code=422, detail=f"Image {attachment.filename} content does not match its declared type")
                width, height = image.size
                if width <= 0 or height <= 0 or width > MAX_IMAGE_DIMENSION or height > MAX_IMAGE_DIMENSION or width * height > MAX_IMAGE_PIXELS:
                    raise HTTPException(status_code=413, detail=f"Image {attachment.filename} dimensions exceed the supported limit")
                image.verify()
    except HTTPException:
        raise
    except Exception as error:
        raise HTTPException(status_code=422, detail=f"Image {attachment.filename} is corrupted or unsupported") from error
    filename = attachment.filename.replace("\\", "/").split("/")[-1].strip()
    filename = re.sub(r"[^\w.() -]", "_", filename, flags=re.UNICODE)[:255] or "image"
    return raw, filename


def _store_request_images(conversation_id: str, message: str, attachments: list[ImageAttachmentInput]):
    stored, paths, total = [], [], 0
    try:
        for attachment in attachments:
            raw, filename = _validated_image(attachment)
            total += len(raw)
            if total > MAX_TOTAL_IMAGE_BYTES:
                raise HTTPException(status_code=413, detail="Images in one message cannot exceed 15 MB total")
            attachment_id, storage_name, path = conversations.create_attachment_file(raw, attachment.media_type)
            paths.append(path)
            stored.append({"id": attachment_id, "filename": filename, "media_type": attachment.media_type, "storage_name": storage_name, "size": len(raw)})
        message_row = conversations.append_user_message_with_attachments(conversation_id, message, stored)
        if message_row is None:
            raise HTTPException(status_code=404, detail="Conversation not found")
        return message_row
    except Exception:
        for path in paths:
            try: path.unlink(missing_ok=True)
            except OSError: pass
        raise


def _conversation_model_history(conversation_id: str):
    config = ContextConfig.from_env()
    return conversations.model_history(conversation_id, recent_tail_messages=config.recent_tail_messages)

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


class ImageAttachmentInput(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    media_type: str = Field(min_length=1, max_length=32)
    data: str = Field(min_length=1, max_length=7_000_000)


class ChatRequest(BaseModel):
    conversation_id: str
    message: str = Field(default="", max_length=100000)
    attachments: list[ImageAttachmentInput] = Field(default_factory=list, max_length=5)
    project_id: UUID | None = None

    @model_validator(mode="after")
    def validate_message_or_image(self):
        if not self.message.strip() and not self.attachments:
            raise ValueError("Enter a message or attach an image")
        return self


class ConversationCreateRequest(BaseModel):
    project_id: UUID | None = None


class RenameConversationRequest(BaseModel):
    title: str = Field(min_length=1, max_length=80)


class ToolResult(BaseModel):
    tool_call_id: str
    content: str


class ContinueChatRequest(BaseModel):
    conversation_id: str
    results: list[ToolResult]
    iteration: int = Field(ge=1)
    project_id: UUID | None = None


class ProposalOutcomeRequest(BaseModel):
    conversation_id: str
    proposal_id: str = Field(min_length=1, max_length=128)
    path: str = Field(min_length=1, max_length=1024)
    status: str
    project_id: UUID | None = None

    @field_validator("status")
    @classmethod
    def validate_status(cls, value):
        if value not in {"accepted", "rejected", "conflict", "failed"}:
            raise ValueError("Invalid proposal status")
        return value


class CommandOutcomeRequest(BaseModel):
    conversation_id: str
    proposal_id: str = Field(min_length=1, max_length=128)
    working_directory: str = Field(min_length=1, max_length=1024)
    status: str
    exit_code: int | None = None
    process_id: str | None = Field(default=None, max_length=128)
    project_id: UUID | None = None

    @field_validator("status")
    @classmethod
    def validate_status(cls, value):
        if value not in {"completed", "rejected", "stopped", "timeout", "failed", "running"}:
            raise ValueError("Invalid command status")
        return value


@app.on_event("startup")
def initialize_conversation_database():
    conversations.initialize()


def _project_key(project_id: UUID | None) -> str | None:
    return str(project_id) if project_id is not None else None


def _require_conversation_scope(conversation_id: str, project_id: UUID | None):
    conversation = conversations.get_conversation(conversation_id, _project_key(project_id))
    if conversation is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return conversation


@app.post("/api/conversations")
def create_conversation(body: ConversationCreateRequest | None = None):
    project_id = _project_key(body.project_id) if body else None
    return conversations.create_conversation(project_id)


@app.get("/api/conversations")
def get_conversations(project_id: UUID | None = None):
    return conversations.list_conversations(_project_key(project_id))


@app.get("/api/conversations/{conversation_id}")
def get_conversation(conversation_id: str, project_id: UUID | None = None):
    conversation = _require_conversation_scope(conversation_id, project_id)
    for message in conversation["messages"]:
        message["attachments"] = [{
            **attachment,
            "url": f"/api/conversations/{conversation_id}/attachments/{attachment['id']}" + (f"?project_id={project_id}" if project_id else ""),
        } for attachment in message.get("attachments", [])]
    return conversation


@app.get("/api/conversations/{conversation_id}/attachments/{attachment_id}")
def get_conversation_attachment(conversation_id: str, attachment_id: str, project_id: UUID | None = None):
    _require_conversation_scope(conversation_id, project_id)
    result = conversations.get_attachment(attachment_id, conversation_id, _project_key(project_id))
    if result is None:
        raise HTTPException(status_code=404, detail="Image attachment not found")
    metadata, data = result
    return Response(content=data, media_type=metadata["media_type"], headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@app.patch("/api/conversations/{conversation_id}")
def patch_conversation(conversation_id: str, body: RenameConversationRequest, project_id: UUID | None = None):
    title = body.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Conversation title cannot be blank")
    conversation = conversations.rename_conversation(conversation_id, title, _project_key(project_id))
    if conversation is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return conversation


@app.delete("/api/conversations/{conversation_id}")
def remove_conversation(conversation_id: str, project_id: UUID | None = None):
    if not conversations.delete_conversation(conversation_id, _project_key(project_id)):
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"deleted": True}


def _send_chat(messages: list[dict[str, str]], *, conversation_id=None, final_only=False) -> dict:
    base_url = os.environ.get("INFERENCE_SERVER_URL", "http://127.0.0.1:8000").rstrip("/")
    config = ContextConfig.from_env()
    manager = ContextManager(config=config, tools=[] if final_only else TOOLS,
                             system_prompt=SYSTEM_PROMPT + ("\n\n" + FINAL_ONLY_PROMPT if final_only else ""),
                             cache_namespace=conversation_id)
    try:
        prepared = manager.prepare(messages)
    except ContextOverflowError as error:
        raise HTTPException(status_code=413, detail=str(error)) from error
    payload_data = {
        "model": os.environ.get("ENTROPY_MODEL_NAME", "entropy-coder"),
        "messages": prepared.messages,
        "temperature": 0.2,
        "max_tokens": config.output_tokens,
        "stream": False,
    }
    if not final_only:
        payload_data.update({
            "tools": TOOLS,
            "tool_choice": "auto",
            "parallel_tool_calls": True,
        })
    payload = json.dumps(payload_data).encode("utf-8")
    request = Request(
        f"{base_url}/v1/chat/completions", data=payload,
        headers={"Content-Type": "application/json"}, method="POST",
    )
    inference_started = time.perf_counter()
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
    finally:
        tool_logger.info("event=qwen_inference conversation_id=%s final_only=%s duration_ms=%.2f", conversation_id, final_only, (time.perf_counter() - inference_started) * 1000)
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
        _require_conversation_scope(body.conversation_id, body.project_id)
        user_message = await asyncio.to_thread(_store_request_images, body.conversation_id, body.message, body.attachments)
        history = await asyncio.to_thread(_conversation_model_history, body.conversation_id)
        started = time.perf_counter()
        try:
            result = await asyncio.to_thread(_send_chat, history or [], conversation_id=body.conversation_id)
        except HTTPException:
            tool_logger.exception("event=model_request_failed conversation_id=%s round=1", body.conversation_id)
            raise
        tool_logger.info("event=model_response conversation_id=%s round=1 duration_ms=%.2f has_tool_calls=%s", body.conversation_id, (time.perf_counter() - started) * 1000, bool(result.get("tool_calls")))
        turn = await _finish_model_turn(body.conversation_id, result, 0)
        public_attachments = [{
            "id": item["id"], "filename": item["filename"], "media_type": item["media_type"], "size": item["size"],
            "url": f"/api/conversations/{body.conversation_id}/attachments/{item['id']}" + (f"?project_id={body.project_id}" if body.project_id else ""),
        } for item in user_message.get("attachments", [])]
        return {**turn, "user_attachments": public_attachments}


async def _finish_model_turn(conversation_id: str, result: dict, iteration: int):
        tool_calls = result.get("tool_calls") or []
        if tool_calls:
            round_number = iteration + 1
            if iteration >= _max_tool_rounds():
                tool_logger.warning("event=round_limit conversation_id=%s round=%s requested_tool_count=%s", conversation_id, round_number, len(tool_calls))
                return await _finish_at_limit(conversation_id)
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


def _limit_fallback(history, limit):
    """Describe only completed operations; never persist unexecuted tool calls."""
    current = []
    for message in reversed(history):
        if message.get("role") == "user":
            break
        current.append(message)
    results = {m.get("tool_call_id") for m in current if m.get("role") == "tool"}
    names = [call.get("function", {}).get("name", "unknown")
             for message in reversed(current) for call in message.get("tool_calls", [])
             if call.get("id") in results]
    from collections import Counter
    counts = ", ".join(f"{name} ({count})" for name, count in Counter(names).items()) or "none"
    return (f"**Partial response:** I reached the limit of {limit} tool rounds. "
            f"Completed tool results: {counts}. The next requested operations were not run, "
            "so the analysis may be incomplete. Ask me to continue with a narrower focus.")


async def _finish_at_limit(conversation_id: str):
    history = await asyncio.to_thread(_conversation_model_history, conversation_id)
    if history is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    answer = ""
    try:
        result = await asyncio.to_thread(_send_chat, history, conversation_id=conversation_id, final_only=True)
        if not result.get("tool_calls"):
            answer = (result.get("content") or "").strip()
    except HTTPException:
        tool_logger.warning("event=limit_summary_failed conversation_id=%s", conversation_id)
    if not answer:
        answer = _limit_fallback(history, _max_tool_rounds())
    else:
        answer = "**Tool round limit reached.** " + answer
    saved = await asyncio.to_thread(conversations.append_assistant_message, conversation_id, answer)
    if saved is None:
        raise HTTPException(status_code=404, detail="Conversation was deleted while generating a response")
    return {"status": "complete", "content": answer, "assistant_message": saved, "partial": True}


@app.post("/api/chat/proposal-outcome")
async def record_proposal_outcome(body: ProposalOutcomeRequest):
    _require_conversation_scope(body.conversation_id, body.project_id)
    content = f"AI file proposal {body.proposal_id} for `{body.path}` was {body.status}."
    if body.status == "conflict":
        content += " It was not applied; the file needs a fresh review."
    elif body.status == "rejected":
        content += " No file changes were applied."
    elif body.status == "failed":
        content += " It could not be applied, so no successful disk change is confirmed."
    else:
        content += " The approved content is now on disk."
    saved = await asyncio.to_thread(conversations.append_assistant_message, body.conversation_id, content)
    if saved is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"assistant_message": saved}


@app.post("/api/chat/command-outcome")
async def record_command_outcome(body: CommandOutcomeRequest):
    _require_conversation_scope(body.conversation_id, body.project_id)
    content = f"AI command proposal `{body.proposal_id}` in `{body.working_directory}` was {body.status}."
    if body.process_id:
        content += f" Process ID: `{body.process_id}`."
    if body.exit_code is not None:
        content += f" Exit code: {body.exit_code}."
    if body.status == "rejected":
        content += " The command was not executed."
    elif body.status in {"running", "timeout", "stopped", "failed"}:
        content += " Completion was not successful or is not confirmed."
    else:
        content += " This status records process completion; inspect terminal output for command results."
    saved = await asyncio.to_thread(conversations.append_assistant_message, body.conversation_id, content)
    if saved is None:
        raise HTTPException(status_code=404, detail="Conversation not found")
    return {"assistant_message": saved}


@app.post("/api/chat/continue")
async def continue_chat(body: ContinueChatRequest):
    if body.iteration > _max_tool_rounds():
        raise HTTPException(status_code=422, detail="Tool round exceeds the configured limit")
    lock = _conversation_locks.setdefault(body.conversation_id, asyncio.Lock())
    async with lock:
        _require_conversation_scope(body.conversation_id, body.project_id)
        history = await asyncio.to_thread(_conversation_model_history, body.conversation_id)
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
            await asyncio.to_thread(conversations.append_tool_result, body.conversation_id, result.tool_call_id, result.content)
        history = await asyncio.to_thread(_conversation_model_history, body.conversation_id)
        started = time.perf_counter()
        try:
            model_result = await asyncio.to_thread(_send_chat, history or [], conversation_id=body.conversation_id)
        except HTTPException:
            tool_logger.exception("event=model_request_failed conversation_id=%s round=%s", body.conversation_id, body.iteration + 1)
            raise
        tool_logger.info("event=model_response conversation_id=%s round=%s duration_ms=%.2f has_tool_calls=%s", body.conversation_id, body.iteration + 1, (time.perf_counter() - started) * 1000, bool(model_result.get("tool_calls")))
        return await _finish_model_turn(body.conversation_id, model_result, body.iteration)
