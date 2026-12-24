# Entropy

Entropy is an early-stage desktop code editor built with Electron, React, TypeScript, Vite, and Monaco. The current work is focused on core IDE functionality. Feature modules are intended to remain independent so optional capabilities can be added later.

## Current architecture

- `frontend/electron/main.cjs` owns the desktop window, workspace selection, filesystem access, terminal sessions, Git subprocesses, and file run processes.
- `frontend/electron/lsp.cjs` owns one TypeScript language server process per window and the LSP message lifecycle. `frontend/src/lsp/monacoLsp.ts` adapts LSP responses to Monaco providers through a validated preload API.
- `frontend/electron/preload.cjs` exposes a small, typed renderer API through `contextBridge`.
- `frontend/src` contains the React application and editor UI.
- `backend` contains a small FastAPI health-check service. The desktop app does not currently depend on it.

The renderer currently supports workspace browsing, file editing and saving, a main-process shell terminal, project-wide text search with replace, Git source control, running JavaScript, Python, Go, and POSIX shell files, persistent editor settings, dark/light themes, and local Entropy extension manifest management. Git features use the installed Git command line; install Git and configure credentials for remote operations. Debugger attachment and extension contributions are not implemented yet.

The renderer runs with context isolation, Node integration disabled, and Electron sandboxing enabled. Workspace file operations are scoped to a directory chosen through the native folder picker. Do not add direct Node.js access to renderer code.

TypeScript/JavaScript and Python language intelligence use the `typescript-language-server` and Pyright npm dependencies. Go uses the official `gopls` language server. Each server starts when a matching file is open and stops when none remain or its window closes. They provide completion, hover, signature help, definition, references, rename, document symbols, code actions, and diagnostics. Node.js 22.22.2 or newer must be available on `PATH`; set `ENTROPY_NODE_PATH` to its executable path when it is not. Pyright does not require a separately installed Python language-server process. Install `gopls` with `go install golang.org/x/tools/gopls@latest` and ensure it is on `PATH`, or set `ENTROPY_GOPLS_PATH` to its executable. See [the official gopls guide](https://go.dev/gopls/) for Go toolchain requirements.

The debugger launches JavaScript through Microsoft’s vendored `vscode-js-debug` DAP server. Python debugging launches `python -m debugpy.adapter` using `ENTROPY_PYTHON_PATH` or `python3`; install `debugpy` in that Python environment with `python -m pip install debugpy` first.

Terminal processes are created, streamed, and stopped by Electron’s main process. POSIX systems use the system `script` utility for a pseudo-terminal; Windows currently uses the command shell with piped input and output. Full terminal resizing and a consistent PTY implementation across platforms are still outstanding.

Settings are stored in Electron’s per-user data directory. Local extensions are folders with an `entropy.extension.json` manifest containing `id`, `name`, `version`, and optional `publisher` and `description` fields. Entropy validates and stores the package, but does not execute extension code or claim VS Code extension compatibility.

## Development

Requirements: Node.js and npm. From `frontend/`:

```sh
npm install
npm run desktop
```

For browser-only frontend development, run `npm run dev`. This does not provide desktop filesystem operations. To create a production frontend bundle, run `npm run build`.

## Entropy AI chat

The chat sidebar sends conversation messages to the FastAPI backend at `http://localhost:8001` by default. Start the backend from the repository root with:

```sh
cp backend/.env.example backend/.env
# Set INFERENCE_SERVER_URL in backend/.env to the base URL of the Qwen/vLLM server.
python3 -m pip install -r backend/requirements.txt
python3 -m uvicorn backend.main:app --host 0.0.0.0 --port 8001
```

Set `VITE_ENTROPY_API_URL` before starting the frontend if the backend uses a different URL. The inference URL should be the server base address, without `/v1/chat/completions`.

Conversations are stored in `conversations.sqlite3` under Electron's per-user application data folder (`frontend` by default, matching the current Electron package name), outside the project workspace. Set `ENTROPY_DATA_DIR` to override this location. SQLite is provided by Python's standard library. The backend creates the schema on startup and keeps history separate for each conversation.

The chat tool loop sends Qwen's structured tool requests to the renderer, which invokes a narrow Electron preload API. Electron executes the five read-only tools against the currently opened workspace and returns bounded results to FastAPI; the server adds them to that conversation and resumes Qwen. Tool calls and tool results are retained in SQLite with their `tool_call_id` relationship and are omitted from the ordinary message display. The tools are `list_files`, `read_file`, `search_files`, `search_code`, and `get_file_info`. Workspace paths are resolved and checked in Electron, symlinks are skipped during traversal, common generated folders and credential files are excluded, and file/result sizes are capped.

Before each model request, the backend ContextManager counts the complete request—including the system message, tool schemas, chat template, history, and tool results—through the vLLM `/tokenize` endpoint. Defaults target 28,000 input tokens, reserve 2,048 output tokens, and keep a 2,048-token safety margin under a 32,768-token context. These values and summarization chunk sizes can be overridden with the `ENTROPY_CONTEXT_*` and `ENTROPY_SUMMARY_*` settings in `backend/.env.example`. Older turns and oversized tool results are summarized only in the request copy; SQLite keeps the original messages. Recent turns and current tool-call/result ID pairs are kept intact. Large current user messages are processed in token-counted chunks; if a safe fit cannot be produced, the backend returns a clear 413 instead of sending an over-budget or silently truncated prompt.

After configuring the inference URL and opening a workspace, try prompts such as “List the files in this project”, “Find where the IDE layout is defined”, or “Read the first 40 lines of backend/main.py”. The inference server must support OpenAI-compatible `tools` and `tool_calls` in chat completions. To run the offline persistence and tool-registry checks from the repository root, use `python -m unittest backend.tests.test_conversations backend.tests.test_tool_registry -v`.

## Implementation plan

1. Inspect the current project and establish a secure Electron main/preload boundary. (Done.)
2. Build the initial IDE shell, workspace explorer, filesystem operations, and Monaco tabs with save support. (Done for the initial slice.)
3. Add terminal and project search. (Search and replace are available; terminal resizing and consistent cross-platform PTY support remain.)
4. Add run/debug foundations, settings, status refinements, and an Entropy-specific extensions foundation. (Persistent settings and local manifest management are available; debugger attachment and extension contributions remain.)
5. Add packaging and validate desktop workflows.

The Python backend is not required for core editor features. Keep desktop filesystem and process operations in the Electron main process or dedicated services, with narrow validated IPC APIs.
