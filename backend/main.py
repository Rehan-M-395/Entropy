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
    messages: list[ChatMessage] = Field(min_length=1, max_length=100)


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


@app.post("/api/chat")
async def chat(body: ChatRequest):
    return {"content": await asyncio.to_thread(_send_chat, [message.model_dump() for message in body.messages])}
