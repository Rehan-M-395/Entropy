const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const DEV_SERVER_URL = "http://localhost:5173";
const windows = new Set();
const workspaces = new Map();
const terminalSessions = new Map();
const ignoredSearchDirectories = new Set([".git", "node_modules", "dist", "build", "target", ".venv", "venv", "__pycache__"]);
const SEARCH_FILE_LIMIT = 5000;
const SEARCH_RESULT_LIMIT = 1500;
const SEARCH_SIZE_LIMIT = 5 * 1024 * 1024;

function isTrustedSender(event) {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || !windows.has(win)) return false;

  const value = event.senderFrame?.url ?? "";
  try {
    const url = new URL(value);
    if (app.isPackaged) {
      return url.protocol === "file:" && path.resolve(decodeURIComponent(url.pathname)) === path.resolve(__dirname, "../dist/index.html");
    }
    return url.origin === DEV_SERVER_URL && (url.pathname === "/" || url.pathname === "/index.html");
  } catch {
    return false;
  }
}

function registerWorkspaceHandler(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
    const win = BrowserWindow.fromWebContents(event.sender);
    const workspace = win && workspaces.get(win);
    if (!workspace) throw new Error("Open a workspace first");
    return handler(workspace, ...args);
  });
}

function assertRelativePath(relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0 || path.isAbsolute(relativePath)) {
    throw new Error("A relative workspace path is required");
  }
  const segments = relativePath.split(/[\\/]+/);
  if (segments.some((segment) => segment === ".." || segment === "")) {
    throw new Error("Path is outside the workspace");
  }
  return path.join(...segments);
}

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

async function resolveWorkspacePath(workspace, relativePath, { allowMissing = false } = {}) {
  const safeRelativePath = assertRelativePath(relativePath);
  const candidate = path.resolve(workspace, safeRelativePath);
  let checkedPath;
  if (allowMissing) {
    try {
      checkedPath = await fs.realpath(candidate);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      checkedPath = await fs.realpath(path.dirname(candidate)).then((dir) => path.join(dir, path.basename(candidate)));
    }
  } else {
    checkedPath = await fs.realpath(candidate);
  }
  if (!isWithin(workspace, checkedPath)) throw new Error("Path is outside the workspace");
  return checkedPath;
}

ipcMain.handle("workspace:open", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) throw new Error("Window is unavailable");

  const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
  if (result.canceled || result.filePaths.length === 0) return null;

  const workspace = await fs.realpath(result.filePaths[0]);
  workspaces.set(win, workspace);
  return { path: workspace, name: path.basename(workspace) || workspace };
});

registerWorkspaceHandler("workspace:list-directory", async (workspace, relativePath = ".") => {
  const directory = relativePath === "." ? workspace : await resolveWorkspacePath(workspace, relativePath);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  return Promise.all(entries.map(async (entry) => {
    const entryPath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        const resolved = await fs.realpath(entryPath);
        if (!isWithin(workspace, resolved)) return { name: entry.name, kind: "blocked" };
        const stat = await fs.stat(resolved);
        return { name: entry.name, kind: stat.isDirectory() ? "directory" : "file" };
      } catch {
        return { name: entry.name, kind: "blocked" };
      }
    }
    return { name: entry.name, kind: entry.isDirectory() ? "directory" : "file" };
  }));
});

registerWorkspaceHandler("workspace:read-file", async (workspace, relativePath) => {
  const filePath = await resolveWorkspacePath(workspace, relativePath);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error("The requested path is not a file");
  return fs.readFile(filePath, "utf8");
});

registerWorkspaceHandler("workspace:write-file", async (workspace, relativePath, content) => {
  if (typeof content !== "string") throw new Error("File content must be text");
  const filePath = await resolveWorkspacePath(workspace, relativePath, { allowMissing: true });
  await fs.writeFile(filePath, content, "utf8");
});

registerWorkspaceHandler("workspace:create", async (workspace, relativePath, kind) => {
  if (kind !== "file" && kind !== "directory") throw new Error("Unsupported entry type");
  const target = await resolveWorkspacePath(workspace, relativePath, { allowMissing: true });
  if (kind === "directory") await fs.mkdir(target);
  else await fs.writeFile(target, "", { encoding: "utf8", flag: "wx" });
});

registerWorkspaceHandler("workspace:rename", async (workspace, relativePath, newName) => {
  if (typeof newName !== "string" || !newName.trim() || /[\\/]/.test(newName) || newName === "." || newName === "..") {
    throw new Error("Enter a valid name");
  }
  const source = await resolveWorkspacePath(workspace, relativePath);
  const destination = await resolveWorkspacePath(workspace, path.posix.join(path.posix.dirname(relativePath.replaceAll("\\", "/")), newName), { allowMissing: true });
  await fs.rename(source, destination);
});

registerWorkspaceHandler("workspace:delete", async (workspace, relativePath) => {
  const target = await resolveWorkspacePath(workspace, relativePath);
  if (target === workspace) throw new Error("The workspace root cannot be deleted");
  await fs.rm(target, { recursive: true, force: false });
});

async function collectWorkspaceFiles(workspace) {
  const files = [];
  const pending = [workspace];
  while (pending.length && files.length < SEARCH_FILE_LIMIT) {
    const directory = pending.pop();
    const entries = await fs.readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !ignoredSearchDirectories.has(entry.name)) {
        pending.push(path.join(directory, entry.name));
      } else if (entry.isFile()) {
        files.push(path.join(directory, entry.name));
        if (files.length >= SEARCH_FILE_LIMIT) break;
      }
    }
  }
  return files;
}

function validateSearchInput(query, caseSensitive) {
  if (typeof query !== "string" || query.length === 0 || query.length > 500) throw new Error("Enter a search term up to 500 characters");
  if (query.includes("\n") || query.includes("\r")) throw new Error("Search one line of text at a time");
  if (typeof caseSensitive !== "boolean") throw new Error("Invalid search options");
}

async function readSearchableFile(workspace, filePath) {
  const resolved = await fs.realpath(filePath);
  if (!isWithin(workspace, resolved)) return null;
  const stat = await fs.stat(resolved);
  if (!stat.isFile() || stat.size > SEARCH_SIZE_LIMIT) return null;
  const content = await fs.readFile(resolved, "utf8");
  return content.includes("\0") ? null : content;
}

ipcMain.handle("search:workspace", async (event, query, caseSensitive = false) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace before searching");
  validateSearchInput(query, caseSensitive);

  const files = await collectWorkspaceFiles(workspace);
  const matches = [];
  let filesSearched = 0;
  for (const filePath of files) {
    const content = await readSearchableFile(workspace, filePath).catch(() => null);
    if (content === null) continue;
    filesSearched += 1;
    const lines = content.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex];
      const haystack = caseSensitive ? line : line.toLocaleLowerCase();
      const needle = caseSensitive ? query : query.toLocaleLowerCase();
      let column = 0;
      while (matches.length < SEARCH_RESULT_LIMIT) {
        const foundAt = haystack.indexOf(needle, column);
        if (foundAt < 0) break;
        matches.push({
          path: path.relative(workspace, filePath).split(path.sep).join("/"),
          line: lineIndex + 1,
          column: foundAt + 1,
          text: line.trim().slice(0, 500),
        });
        column = foundAt + Math.max(query.length, 1);
      }
      if (matches.length >= SEARCH_RESULT_LIMIT) break;
    }
    if (matches.length >= SEARCH_RESULT_LIMIT) break;
  }
  return { matches, filesSearched, truncated: files.length >= SEARCH_FILE_LIMIT || matches.length >= SEARCH_RESULT_LIMIT };
});

ipcMain.handle("search:replace", async (event, query, replacement, caseSensitive = false) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace before replacing text");
  validateSearchInput(query, caseSensitive);
  if (typeof replacement !== "string" || replacement.length > 10000) throw new Error("Replacement text is too long");

  const files = await collectWorkspaceFiles(workspace);
  if (files.length >= SEARCH_FILE_LIMIT) throw new Error("Replace is limited to workspaces with fewer than 5,000 files. Narrow the search scope and try again.");
  let replacementCount = 0;
  let filesChanged = 0;
  const changedPaths = [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "g" : "gi");
  for (const filePath of files) {
    const content = await readSearchableFile(workspace, filePath).catch(() => null);
    if (content === null) continue;
    let count = 0;
    const updated = content.replace(pattern, () => { count += 1; return replacement; });
    if (count > 0) {
      const safePath = await fs.realpath(filePath);
      if (!isWithin(workspace, safePath)) continue;
      const current = await fs.readFile(safePath, "utf8");
      if (current !== content) continue;
      await fs.writeFile(safePath, updated, "utf8");
      replacementCount += count;
      filesChanged += 1;
      changedPaths.push(path.relative(workspace, filePath).split(path.sep).join("/"));
    }
  }
  return { replacementCount, filesChanged, changedPaths, truncated: files.length >= SEARCH_FILE_LIMIT };
});

ipcMain.handle("terminal:start", async (event, columns = 80, rows = 24) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!win || !workspace) throw new Error("Open a workspace before starting a terminal");
  if (!Number.isInteger(columns) || columns < 20 || columns > 500 || !Number.isInteger(rows) || rows < 5 || rows > 200) {
    throw new Error("Invalid terminal dimensions");
  }

  const id = randomUUID();
  const env = { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
  let command;
  let args;
  if (process.platform === "win32") {
    command = process.env.COMSPEC || "cmd.exe";
    args = [];
  } else {
    command = "script";
    const shellCommand = `stty cols ${columns} rows ${rows}; exec "\${SHELL:-/bin/bash}" -i`;
    args = process.platform === "darwin"
      ? ["-q", "/dev/null", "/bin/sh", "-c", shellCommand]
      : ["-q", "-e", "-f", "-c", shellCommand, "/dev/null"];
  }

  const activeCount = [...terminalSessions.values()].filter((session) => session.win === win).length;
  if (activeCount >= 4) throw new Error("Close a terminal before opening another (maximum 4)");

  const child = spawn(command, args, { cwd: workspace, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
  terminalSessions.set(id, { child, win });
  const send = (type, value) => {
    if (!win.isDestroyed()) win.webContents.send("terminal:event", { id, type, value });
  };
  child.stdout.on("data", (data) => send("data", data.toString("utf8")));
  child.stderr.on("data", (data) => send("data", data.toString("utf8")));
  child.on("error", (error) => send("error", error.message));
  child.on("close", (code) => {
    terminalSessions.delete(id);
    send("exit", code);
  });
  return { id, platform: process.platform };
});

function getTerminalSession(event, id) {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  if (typeof id !== "string") throw new Error("Invalid terminal session");
  const session = terminalSessions.get(id);
  if (!session || session.win !== BrowserWindow.fromWebContents(event.sender)) throw new Error("Terminal session is unavailable");
  return session;
}

ipcMain.handle("terminal:write", (event, id, data) => {
  const { child } = getTerminalSession(event, id);
  if (typeof data !== "string" || data.length > 65536) throw new Error("Invalid terminal input");
  child.stdin.write(data);
});

ipcMain.handle("terminal:close", (event, id) => {
  const { child } = getTerminalSession(event, id);
  child.stdin.end("\u0004");
  const timer = setTimeout(() => {
    if (process.platform === "win32") child.kill("SIGTERM");
    else { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already exited */ } }
  }, 1200);
  timer.unref();
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1000,
    minHeight: 650,
    title: "Entropy",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  windows.add(win);
  win.on("closed", () => {
    windows.delete(win);
    workspaces.delete(win);
    for (const [id, session] of terminalSessions) {
      if (session.win === win) {
        if (process.platform === "win32") session.child.kill("SIGTERM");
        else { try { process.kill(-session.child.pid, "SIGTERM"); } catch { /* already exited */ } }
        terminalSessions.delete(id);
      }
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    let trusted = false;
    try {
      const parsed = new URL(url);
      trusted = app.isPackaged
        ? parsed.protocol === "file:" && path.resolve(decodeURIComponent(parsed.pathname)) === path.resolve(__dirname, "../dist/index.html")
        : parsed.origin === DEV_SERVER_URL;
    } catch {
      trusted = false;
    }
    if (!trusted) event.preventDefault();
  });

  if (app.isPackaged) void win.loadFile(path.join(__dirname, "../dist/index.html"));
  else void win.loadURL(DEV_SERVER_URL);
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  for (const { child } of terminalSessions.values()) {
    if (process.platform === "win32") child.kill("SIGTERM");
    else { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already exited */ } }
  }
  terminalSessions.clear();
});
