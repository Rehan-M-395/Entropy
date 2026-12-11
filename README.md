# Entropy

Entropy is an early-stage desktop code editor built with Electron, React, TypeScript, Vite, and Monaco. The current work is focused on core IDE functionality. Feature modules are intended to remain independent so optional capabilities can be added later.

## Current architecture

- `frontend/electron/main.cjs` owns the desktop window, workspace selection, and filesystem access.
- `frontend/electron/preload.cjs` exposes a small, typed renderer API through `contextBridge`.
- `frontend/src` contains the React application and editor UI.
- `backend` contains a small FastAPI health-check service. The desktop app does not currently depend on it.

The renderer currently supports workspace browsing, file editing and saving, a main-process shell terminal, and project-wide text search with replace.

The renderer runs with context isolation, Node integration disabled, and Electron sandboxing enabled. Workspace file operations are scoped to a directory chosen through the native folder picker. Do not add direct Node.js access to renderer code.

Terminal processes are created, streamed, and stopped by Electron’s main process. POSIX systems use the system `script` utility for a pseudo-terminal; Windows currently uses the command shell with piped input and output. Full terminal resizing and a consistent PTY implementation across platforms are still outstanding.

## Development

Requirements: Node.js and npm. From `frontend/`:

```sh
npm install
npm run desktop
```

For browser-only frontend development, run `npm run dev`. This does not provide desktop filesystem operations. To create a production frontend bundle, run `npm run build`.

## Implementation plan

1. Inspect the current project and establish a secure Electron main/preload boundary. (Done.)
2. Build the initial IDE shell, workspace explorer, filesystem operations, and Monaco tabs with save support. (Done for the initial slice.)
3. Add terminal and project search. (Search and replace are available; terminal resizing and consistent cross-platform PTY support remain.)
4. Add Git, run/debug foundations, settings, status bar, and an Entropy-specific extensions foundation.
5. Add packaging and validate desktop workflows.

The Python backend is not required for core editor features. Keep desktop filesystem and process operations in the Electron main process or dedicated services, with narrow validated IPC APIs.
