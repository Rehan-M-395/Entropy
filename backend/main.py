import asyncio
import json
import os
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field, field_validator
from dotenv import load_dotenv
if __package__:
    from . import conversations
else:
    import conversations

load_dotenv(Path(__file__).with_name(".env"))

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


def _send_chat(messages: list[dict[str, str]]) -> str:
    base_url = os.environ.get("INFERENCE_SERVER_URL", "http://127.0.0.1:8000").rstrip("/")
    payload = json.dumps({
        "model": "entropy-coder",
        "messages": messages,
        "temperature": 0.2,
        "max_tokens": 2048,
        "stream": False,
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
        content = result["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError) as error:
        raise HTTPException(status_code=502, detail="Inference server response did not contain a chat message") from error
    if not isinstance(content, str):
        raise HTTPException(status_code=502, detail="Inference server returned an unsupported message format")
    return content


_conversation_locks: dict[str, asyncio.Lock] = {}


@app.post("/api/chat")
async def chat(body: ChatRequest):
    lock = _conversation_locks.setdefault(body.conversation_id, asyncio.Lock())
    async with lock:
        user_message = await asyncio.to_thread(conversations.append_user_message, body.conversation_id, body.message)
        if user_message is None:
            raise HTTPException(status_code=404, detail="Conversation not found")
        history = await asyncio.to_thread(conversations.conversation_messages, body.conversation_id)
        try:
            answer = await asyncio.to_thread(_send_chat, [{"role": item["role"], "content": item["content"]} for item in history or []])
        except HTTPException:
            raise
        assistant_message = await asyncio.to_thread(conversations.append_assistant_message, body.conversation_id, answer)
        if assistant_message is None:
            raise HTTPException(status_code=404, detail="Conversation was deleted while generating a response")
        conversation = await asyncio.to_thread(conversations.get_conversation, body.conversation_id)
        return {"content": answer, "user_message": user_message, "assistant_message": assistant_message, "conversation": {key: conversation[key] for key in ("id", "title", "created_at", "updated_at")}}
