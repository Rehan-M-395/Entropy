const { app, BrowserWindow, dialog, ipcMain, shell } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const lsp = require("./lsp.cjs");
const debug = require("./debug.cjs");
const { resolveSearchCodeDirectory } = require("./searchCodePath.cjs");
const { scanWorkspaceCode } = require("./searchCodeScanner.cjs");
const { WorkspaceProposalStore } = require("./workspaceWriteTools.cjs");
const { AITerminalManager } = require("./aiTerminalManager.cjs");
const { ProjectRegistry } = require("./projectRegistry.cjs");

const DEV_SERVER_URL = "http://localhost:5173";
const windows = new Set();
const workspaces = new Map();
const workspaceProposals = new WorkspaceProposalStore({ fsPromises: fs });
const projectRegistry = new ProjectRegistry({ fsPromises: fs });
const aiTerminal = new AITerminalManager({ fsPromises: fs, onEvent: (payload) => {
  for (const win of windows) {
    if (!win.isDestroyed() && workspaces.get(win) === payload.workspace) {
      const { workspace: _workspace, ...event } = payload;
      win.webContents.send("agent:command-event", event);
    }
  }
} });
const terminalSessions = new Map();
const runSessions = new Map();
const ignoredSearchDirectories = new Set([".git", "node_modules", "dist", "build", "target", ".venv", "venv", "__pycache__"]);
const SEARCH_FILE_LIMIT = 5000;
const SEARCH_RESULT_LIMIT = 1500;
const SEARCH_SIZE_LIMIT = 5 * 1024 * 1024;
const GIT_OUTPUT_LIMIT = 1024 * 1024;
function boundedPositiveEnv(name, fallback, maximum) {
  const parsed = Number.parseInt(process.env[name] || "", 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}
const SEARCH_CODE_MAX_FILES = boundedPositiveEnv("ENTROPY_SEARCH_CODE_MAX_FILES", 5000, 100000);
const SEARCH_CODE_TIME_LIMIT_MS = boundedPositiveEnv("ENTROPY_SEARCH_CODE_TIME_LIMIT_MS", 30000, 300000);
const DEFAULT_SETTINGS = Object.freeze({
  theme: "dark",
  editorFontSize: 14,
  editorFontFamily: "Cascadia Code",
  tabSize: 2,
  wordWrap: false,
  minimap: false,
  autoSave: "off",
  autoSaveDelay: 1000,
  terminalFontSize: 13,
  aiChangeApproval: "ask",
  aiCommandApproval: "ask",
});
let settingsQueue = Promise.resolve();
let editorSessionQueue = Promise.resolve();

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

function settingsFilePath() {
  return path.join(app.getPath("userData"), "settings.json");
}

function editorSessionFilePath() {
  return path.join(app.getPath("userData"), "editor-session.json");
}

function persistEditorSession(session) {
  const operation = editorSessionQueue.catch(() => {}).then(async () => {
    const filePath = editorSessionFilePath();
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(session), "utf8");
    await fs.rename(temporary, filePath);
  });
  editorSessionQueue = operation;
  return operation;
}

async function readSettingsFile() {
  try {
    const parsed = JSON.parse(await fs.readFile(settingsFilePath(), "utf8"));
    return validateSettings(parsed, true);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function validateSettings(input, allowPartial = false) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid settings object");
  const result = allowPartial ? { ...DEFAULT_SETTINGS } : {};
  const source = input;
  const allowedKeys = Object.keys(DEFAULT_SETTINGS);
  for (const key of Object.keys(source)) if (!allowedKeys.includes(key)) throw new Error(`Unsupported setting: ${key}`);
  const values = { ...DEFAULT_SETTINGS, ...source };
  if (!allowPartial && Object.keys(source).length !== allowedKeys.length) throw new Error("Incomplete settings object");
  if (values.theme !== "dark" && values.theme !== "light") throw new Error("Invalid theme");
  if (!Number.isInteger(values.editorFontSize) || values.editorFontSize < 10 || values.editorFontSize > 30) throw new Error("Editor font size must be 10–30");
  if (!["Cascadia Code", "Consolas", "Fira Code", "JetBrains Mono", "Monaco"].includes(values.editorFontFamily)) throw new Error("Unsupported editor font family");
  if (![2, 4, 8].includes(values.tabSize)) throw new Error("Tab size must be 2, 4, or 8");
  if (typeof values.wordWrap !== "boolean" || typeof values.minimap !== "boolean") throw new Error("Invalid editor setting");
  if (!["off", "afterDelay", "onFocusChange", "onWindowChange"].includes(values.autoSave)) throw new Error("Invalid auto-save setting");
  if (![500, 1000, 2000, 5000].includes(values.autoSaveDelay)) throw new Error("Invalid auto-save delay");
  if (!Number.isInteger(values.terminalFontSize) || values.terminalFontSize < 10 || values.terminalFontSize > 24) throw new Error("Terminal font size must be 10–24");
  if (!["ask", "review", "auto"].includes(values.aiChangeApproval)) throw new Error("Invalid AI file-change approval mode");
  if (!["ask", "review", "auto"].includes(values.aiCommandApproval)) throw new Error("Invalid AI command approval mode");
  return { ...result, ...values };
}

ipcMain.handle("settings:get", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  return readSettingsFile();
});

ipcMain.handle("settings:update", async (event, partial) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const updated = settingsQueue.catch(() => {}).then(async () => {
    const current = await readSettingsFile();
    const next = validateSettings({ ...current, ...partial });
    const filePath = settingsFilePath();
    const directory = path.dirname(filePath);
    await fs.mkdir(directory, { recursive: true });
    const temporary = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(next, null, 2), "utf8");
    await fs.rename(temporary, filePath);
    return next;
  });
  settingsQueue = updated;
  return updated;
});

function extensionManifestPath(extensionDirectory) {
  return path.join(extensionDirectory, "entropy.extension.json");
}

function validateExtensionManifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Extension manifest must be a JSON object");
  const { id, name, version, description = "", publisher = "Local" } = value;
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) throw new Error("Manifest id must use 2–64 lowercase letters, numbers, dots, dashes, or underscores");
  if (typeof name !== "string" || !name.trim() || name.length > 100) throw new Error("Manifest name is required and must be under 100 characters");
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(version)) throw new Error("Manifest version must use semantic version format, such as 1.0.0");
  if (typeof description !== "string" || description.length > 500) throw new Error("Manifest description must be under 500 characters");
  if (typeof publisher !== "string" || !publisher.trim() || publisher.length > 100) throw new Error("Manifest publisher is invalid");
  return { id, name: name.trim(), version, description, publisher: publisher.trim() };
}

async function listInstalledExtensions() {
  const extensionRoot = path.join(app.getPath("userData"), "extensions");
  await fs.mkdir(extensionRoot, { recursive: true });
  const directories = await fs.readdir(extensionRoot, { withFileTypes: true });
  const installed = [];
  for (const entry of directories) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = JSON.parse(await fs.readFile(extensionManifestPath(path.join(extensionRoot, entry.name)), "utf8"));
      installed.push({ ...validateExtensionManifest(manifest), installed: true });
    } catch { /* Ignore folders without a valid Entropy manifest. */ }
  }
  return installed.sort((a, b) => a.name.localeCompare(b.name));
}

async function validateExtensionFolder(folder) {
  let totalBytes = 0;
  let fileCount = 0;
  const pending = [folder];
  while (pending.length) {
    const current = pending.pop();
    const entries = await fs.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) throw new Error("Extensions cannot contain symbolic links");
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(entryPath);
      else if (entry.isFile()) {
        fileCount += 1;
        totalBytes += (await fs.stat(entryPath)).size;
        if (fileCount > 2000 || totalBytes > 50 * 1024 * 1024) throw new Error("Extension package exceeds the 2,000-file or 50 MB limit");
      }
    }
  }
}

ipcMain.handle("extensions:list", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  return listInstalledExtensions();
});

ipcMain.handle("extensions:install", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, { properties: ["openDirectory"] });
  if (result.canceled || result.filePaths.length === 0) return null;
  const source = await fs.realpath(result.filePaths[0]);
  const manifest = validateExtensionManifest(JSON.parse(await fs.readFile(extensionManifestPath(source), "utf8")));
  await validateExtensionFolder(source);
  const extensionRoot = path.join(app.getPath("userData"), "extensions");
  await fs.mkdir(extensionRoot, { recursive: true });
  const destination = path.join(extensionRoot, manifest.id);
  try { await fs.access(destination); throw new Error(`Extension ${manifest.id} is already installed`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await fs.cp(source, destination, { recursive: true, errorOnExist: true, force: false, dereference: false });
  return manifest;
});

ipcMain.handle("extensions:uninstall", async (event, id) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) throw new Error("Invalid extension id");
  const extensionRoot = path.join(app.getPath("userData"), "extensions");
  const destination = path.resolve(extensionRoot, id);
  if (!isWithin(extensionRoot, destination) || destination === extensionRoot) throw new Error("Invalid extension location");
  await fs.rm(destination, { recursive: true, force: false });
});

function registerWorkspaceHandler(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
    const win = BrowserWindow.fromWebContents(event.sender);
    const workspace = win && workspaces.get(win);
    if (!workspace) throw new Error("Open a workspace first");
    return handler(workspace, ...args, event, win);
  });
}

function assertRelativePath(relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0 || path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)) {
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
  lsp.stop(win);
  workspaces.set(win, workspace);
  await persistEditorSession({ workspace, openFiles: [], activePath: null });
  return { path: workspace, name: path.basename(workspace) || workspace };
});

ipcMain.handle("lsp:sync", async (event, documents) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!win || !workspace) throw new Error("Open a workspace first");
  if (!Array.isArray(documents) || documents.length > 100) throw new Error("Invalid language server document list");
  const active = documents.filter((document) => document && typeof document.path === "string" && typeof document.text === "string" && document.text.length <= 2 * 1024 * 1024 && ["javascript", "javascriptreact", "typescript", "typescriptreact", "python", "go"].includes(document.languageId));
  if (!active.length) { lsp.stop(win); return; }
  const documentsByServer = {
    typescript: active.filter((document) => document.languageId !== "python" && document.languageId !== "go"),
    python: active.filter((document) => document.languageId === "python"),
    go: active.filter((document) => document.languageId === "go"),
  };
  for (const [serverKind, serverDocuments] of Object.entries(documentsByServer)) {
    if (serverDocuments.length && !lsp.isRunning(win, serverKind)) await lsp.start(win, workspace, serverKind);
    if (!serverDocuments.length) lsp.stop(win, serverKind);
  }
  await Promise.all(Object.entries(documentsByServer).flatMap(([serverKind, serverDocuments]) => serverDocuments.map(async (document) => {
    const safe = await resolveWorkspacePath(workspace, document.path);
    if (!(await fs.stat(safe)).isFile()) throw new Error("Language server documents must be files");
    await lsp.syncDocument(win, document.path, document.languageId, document.text, serverKind);
  })));
  lsp.closeMissing(win, {
    typescript: new Set(documentsByServer.typescript.map((document) => document.path)),
    python: new Set(documentsByServer.python.map((document) => document.path)),
    go: new Set(documentsByServer.go.map((document) => document.path)),
  });
});

ipcMain.handle("lsp:request", async (event, relativePath, method, params) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  if (typeof relativePath !== "string" || typeof method !== "string" || JSON.stringify(params ?? {}).length > 64 * 1024) throw new Error("Invalid language server request");
  await resolveWorkspacePath(workspace, relativePath);
  return lsp.execute(win, relativePath, method, params);
});

ipcMain.handle("debug:start", async (event, relativePath) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!win || !workspace) throw new Error("Open a workspace before debugging");
  const filePath = await resolveWorkspacePath(workspace, relativePath);
  if (!(await fs.stat(filePath)).isFile()) throw new Error("Choose a source file to debug");
  const extension = path.extname(filePath).toLowerCase();
  const language = [".js", ".mjs", ".cjs"].includes(extension) ? "node" : extension === ".py" ? "python" : null;
  if (!language) throw new Error("Debugging supports JavaScript and Python files");
  return debug.start(win, workspace, filePath, language);
});

ipcMain.handle("debug:request", async (event, id, command, args) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || typeof id !== "string" || typeof command !== "string") throw new Error("Invalid debug request");
  return debug.control(win, id, command, args);
});

ipcMain.handle("workspace:restore", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) throw new Error("Window is unavailable");
  let session;
  try { session = JSON.parse(await fs.readFile(editorSessionFilePath(), "utf8")); }
  catch { return null; }
  if (typeof session.workspace !== "string" || !Array.isArray(session.openFiles)) return null;
  let workspace;
  try {
    workspace = await fs.realpath(session.workspace);
    if (!(await fs.stat(workspace)).isDirectory()) return null;
  } catch { return null; }
  lsp.stop(win);
  workspaces.set(win, workspace);
  const openFiles = [];
  for (const candidate of session.openFiles.slice(0, 100)) {
    try {
      const relativePath = assertRelativePath(candidate);
      const filePath = await resolveWorkspacePath(workspace, relativePath);
      if ((await fs.stat(filePath)).isFile()) openFiles.push(relativePath.split(path.sep).join("/"));
    } catch { /* Missing or invalid files are skipped during session restore. */ }
  }
  const activePath = openFiles.includes(session.activePath) ? session.activePath : openFiles.at(-1) ?? null;
  return { workspace: { path: workspace, name: path.basename(workspace) || workspace }, openFiles, activePath };
});

ipcMain.handle("workspace:project-id", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  return projectRegistry.getProjectId(workspace);
});

ipcMain.handle("editor:save-session", async (event, openFiles, activePath) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  if (!Array.isArray(openFiles) || openFiles.length > 100 || !openFiles.every((file) => typeof file === "string")) {
    throw new Error("Invalid editor session");
  }
  const normalized = [...new Set(openFiles.map((file) => assertRelativePath(file).split(path.sep).join("/")))];
  if (activePath !== null && (typeof activePath !== "string" || !normalized.includes(activePath))) throw new Error("Invalid active editor tab");
  await persistEditorSession({ workspace, openFiles: normalized, activePath });
});

ipcMain.handle("workspace:choose-save-as", async (event, suggestedPath) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!win || !workspace) throw new Error("Open a workspace before using Save As");
  if (typeof suggestedPath !== "string") throw new Error("Invalid suggested file name");
  const suggested = assertRelativePath(suggestedPath);
  const result = await dialog.showSaveDialog(win, { defaultPath: path.join(workspace, suggested) });
  if (result.canceled || !result.filePath) return null;
  const selectedPath = path.resolve(result.filePath);
  let safePath;
  try { safePath = await fs.realpath(selectedPath); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    safePath = path.join(await fs.realpath(path.dirname(selectedPath)), path.basename(selectedPath));
  }
  if (!isWithin(workspace, safePath)) throw new Error("Save As must stay inside the selected workspace");
  const relativePath = path.relative(workspace, selectedPath).split(path.sep).join("/");
  return assertRelativePath(relativePath).split(path.sep).join("/");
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

const toolExcludedDirectories = new Set([".git", "node_modules", "dist", "build", "target", ".venv", "venv", "__pycache__", ".next", "coverage"]);
const toolSecretPattern = /(^\.env(?:\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|id_rsa|id_ed25519|credentials|secrets?\.)/i;
function assertToolPath(relativePath = ".") {
  if (typeof relativePath !== "string" || !relativePath || path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) || relativePath.split(/[\\/]+/).some((part) => part === "..")) throw new Error("Path must stay inside the open workspace");
  return relativePath === "." ? "." : relativePath;
}
function isSecretToolPath(relativePath) { return relativePath.split(/[\\/]+/).some((part) => toolSecretPattern.test(part)); }
async function toolPath(workspace, relativePath, { allowRoot = false } = {}) {
  const safe = assertToolPath(relativePath);
  if (safe === "." && allowRoot) return workspace;
  const resolved = await resolveWorkspacePath(workspace, safe);
  if (isSecretToolPath(safe)) throw new Error("This file is excluded because it may contain credentials");
  return resolved;
}

registerWorkspaceHandler("agent:execute-tool", async (workspace, name, args, context = {}, event) => {
  const senderEvent = context?.sender ? context : event;
  const toolContext = context?.sender ? {} : (context || {});
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Invalid tool arguments");
  if (toolContext.projectId && await projectRegistry.getProjectId(workspace) !== toolContext.projectId) {
    throw new Error("This chat belongs to a different workspace project");
  }
  if (name === "run_command") {
    const settings = await readSettingsFile();
    const proposal = await aiTerminal.propose(workspace, args, settings.aiCommandApproval, toolContext.conversationId);
    return proposal;
  }
  if (name === "get_terminal_output") return aiTerminal.getOutput(args.process_id, workspace);
  if (name === "stop_command") return aiTerminal.stop(args.process_id, workspace);
  const maxEntries = 300;
  const walk = async (start, recursive, maxDepth, includeHidden, callback, resolvedRoot = null) => {
    const root = resolvedRoot || await toolPath(workspace, start || ".", { allowRoot: true });
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) throw new Error("Path is not a directory");
    const output = [];
    let visited = 0;
    const visit = async (dir, relative, depth) => {
      if (depth > 32 || visited >= maxEntries) return;
      const entries = await fs.readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (visited >= maxEntries) break;
        if ((!includeHidden && entry.name.startsWith(".")) || toolExcludedDirectories.has(entry.name)) continue;
        const rel = relative ? `${relative}/${entry.name}` : entry.name;
        if (isSecretToolPath(rel) || entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        let itemStat; try { itemStat = await fs.stat(full); } catch { continue; }
        const item = { path: rel, type: itemStat.isDirectory() ? "directory" : "file" };
        visited += 1;
        await callback(item, full, itemStat, output);
        if (recursive && itemStat.isDirectory() && (maxDepth == null || depth < maxDepth)) await visit(full, rel, depth + 1);
      }
    };
    await visit(root, start === "." || !start ? "" : start, 0);
    return output;
  };
  if (name === "list_files") return walk(args.path || ".", Boolean(args.recursive), args.max_depth ?? null, Boolean(args.include_hidden), async (item, _full, _stat, output) => output.push(item));
  if (name === "search_files") {
    const query = String(args.query || ""); if (!query) throw new Error("Search query is required");
    const pattern = query.includes("*") || query.includes("?") ? new RegExp(`^${query.replace(/[.+^${}()|[\\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "i") : null;
    const limit = Math.min(Math.max(Number(args.max_results) || 50, 1), 200), matches = [];
    await walk(args.path || ".", true, 32, false, async (item, _full, _stat, output) => {
      output.push(item);
      if (matches.length >= limit) return;
      const namePart = item.path.split("/").pop();
      if ((pattern ? pattern.test(namePart) : namePart.toLowerCase().includes(query.toLowerCase())) && (!args.extension || namePart.toLowerCase().endsWith(String(args.extension).startsWith(".") ? String(args.extension).toLowerCase() : `.${String(args.extension).toLowerCase()}`))) matches.push(item.path);
    });
    return { matches, truncated: matches.length >= limit };
  }
  if (name === "search_code") {
    const query = String(args.query || ""); if (!query) throw new Error("Search query is required");
    const searchRoot = await resolveSearchCodeDirectory(workspace, args.path || ".", toolPath, fs.stat);
    return scanWorkspaceCode({
      root: searchRoot,
      relativeRoot: args.path || ".",
      query,
      caseSensitive: Boolean(args.case_sensitive),
      filePattern: args.file_pattern,
      maxResults: args.max_results,
      maxFiles: SEARCH_CODE_MAX_FILES,
      timeLimitMs: SEARCH_CODE_TIME_LIMIT_MS,
      maxFileSize: 1024 * 1024,
      excludedDirectories: toolExcludedDirectories,
      isSecretPath: isSecretToolPath,
      resolveDirectory: (relativePath) => toolPath(workspace, relativePath),
      fsPromises: fs,
    });
  }
  if (name === "create_file") {
    const proposal = await workspaceProposals.proposeCreate(workspace, args.path, args.content, {
      assertRelativePath,
      isSecretPath: isSecretToolPath,
      fsPromises: fs,
      conversationId: toolContext.conversationId,
    });
    const currentSettings = await readSettingsFile();
    if (currentSettings.aiChangeApproval === "auto") {
      try {
        const applied = await workspaceProposals.accept(proposal.proposal_id, workspace, { assertRelativePath, isSecretPath: isSecretToolPath });
        senderEvent.sender.send("workspace:proposal-applied", { path: applied.path, change_type: applied.change_type, content: applied.proposed_content });
        return applied;
      } catch (error) { return { ...proposal, status: "failed", error: error.message }; }
    }
    return proposal;
  }
  if (name === "edit_file") {
    const proposal = await workspaceProposals.proposeEdit(workspace, args.path, args.content, {
      assertRelativePath,
      isSecretPath: isSecretToolPath,
      fsPromises: fs,
      conversationId: toolContext.conversationId,
    });
    const currentSettings = await readSettingsFile();
    if (currentSettings.aiChangeApproval === "auto") {
      try {
        const applied = await workspaceProposals.accept(proposal.proposal_id, workspace, { assertRelativePath, isSecretPath: isSecretToolPath });
        senderEvent.sender.send("workspace:proposal-applied", { path: applied.path, change_type: applied.change_type, content: applied.proposed_content });
        return applied;
      } catch (error) { return { ...proposal, status: "failed", error: error.message }; }
    }
    return proposal;
  }
  if (name === "read_file") {
    const rel = assertToolPath(args.path); const full = await toolPath(workspace, rel);
    const stat = await fs.stat(full); if (!stat.isFile()) throw new Error("Path is not a file");
    if (stat.size > 1024 * 1024) throw new Error("File exceeds 1 MB. Read a smaller file or use a more focused search.");
    const text = await fs.readFile(full, "utf8"); if (text.includes("\u0000")) throw new Error("Binary files cannot be read as text");
    const lines = text.split(/\r?\n/); const start = Math.max(1, Number(args.start_line) || 1); const end = Math.min(lines.length, Number(args.end_line) || lines.length);
    if (end < start) throw new Error("end_line must be greater than or equal to start_line");
    return { path: rel, line_count: lines.length, start_line: start, end_line: end, content: lines.slice(start - 1, end).join("\n") };
  }
  if (name === "get_file_info") {
    const rel = assertToolPath(args.path); const full = await toolPath(workspace, rel, { allowRoot: true }); const stat = await fs.stat(full);
    return { path: rel, name: path.basename(full), type: stat.isDirectory() ? "directory" : "file", extension: stat.isFile() ? path.extname(full) : null, size_bytes: stat.isFile() ? stat.size : null, modified_at: stat.mtime.toISOString(), readable: Boolean(stat.mode & 0o444) };
  }
  throw new Error("Unknown local tool");
});

registerWorkspaceHandler("agent:command:accept", async (workspace, proposalId) => aiTerminal.accept(proposalId, workspace));
registerWorkspaceHandler("agent:command:reject", async (workspace, proposalId) => aiTerminal.reject(proposalId, workspace));
registerWorkspaceHandler("agent:command:list", async (workspace) => aiTerminal.list(workspace));
registerWorkspaceHandler("agent:command:input", async (workspace, processId, value) => aiTerminal.input(processId, workspace, value));
registerWorkspaceHandler("agent:command:stop", async (workspace, processId) => aiTerminal.stop(processId, workspace));

ipcMain.handle("agent:proposal:list", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) return [];
  return workspaceProposals.list(workspace);
});

ipcMain.handle("agent:proposal:accept", async (event, proposalId) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  const proposal = await workspaceProposals.accept(proposalId, workspace, { assertRelativePath, isSecretPath: isSecretToolPath });
  win.webContents.send("workspace:proposal-applied", { path: proposal.path, change_type: proposal.change_type, content: proposal.proposed_content });
  return proposal;
});

ipcMain.handle("agent:proposal:reject", async (event, proposalId) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  return workspaceProposals.reject(proposalId, workspace);
});

ipcMain.handle("agent:proposal:conflict", async (event, proposalId, message) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  return workspaceProposals.markConflict(proposalId, workspace, String(message || "Unsaved editor changes need to be resolved first"));
});

ipcMain.on("agent:tool-log", (event, payload) => {
  if (!isTrustedSender(event) || !payload || typeof payload !== "object") return;
  const allowedEvents = new Set(["round_start", "tool_start", "tool_complete", "round_complete"]);
  if (!allowedEvents.has(payload.event) || typeof payload.round !== "number") return;
  const redacted = (value, key = "") => {
    if (/password|secret|token|credential|private.?key|api.?key|^content$|^command$/i.test(key)) return "[REDACTED]";
    if (typeof value === "string") return /(^|[/\\])\.env(?:\.|$)|\.pem$|\.key$|id_rsa|id_ed25519|credentials/i.test(value) ? "[REDACTED]" : value;
    if (Array.isArray(value)) return value.map((item) => redacted(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redacted(child, childKey)]));
    return value;
  };
  const record = { ...redacted(payload), component: "electron" };
  console.info(`entropy.tools ${JSON.stringify(record)}`);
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

function runGit(workspace, args, { timeoutMs = 30000, outputLimit = GIT_OUTPUT_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd: workspace,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let received = 0;
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const collect = (target) => (chunk) => {
      received += chunk.length;
      if (received > outputLimit) {
        child.kill();
        finish(new Error("Git output exceeded the allowed size"));
        return;
      }
      if (target === "stdout") stdout += chunk.toString("utf8");
      else stderr += chunk.toString("utf8");
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    child.on("error", (error) => finish(new Error(`Could not start Git: ${error.message}`)));
    child.on("close", (code) => {
      if (code === 0) finish(null, { stdout, stderr });
      else finish(new Error(stderr.trim() || `Git exited with code ${code}`));
    });
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("Git command timed out"));
    }, timeoutMs);
    timer.unref();
  });
}

async function ensureWorkspaceRepository(workspace) {
  const { stdout } = await runGit(workspace, ["rev-parse", "--show-toplevel"]);
  const repositoryRoot = await fs.realpath(stdout.trim());
  if (repositoryRoot !== workspace) throw new Error("Open the repository root folder to use Git safely");
  return repositoryRoot;
}

function parsePorcelainStatus(output) {
  const items = output.split("\0");
  const staged = [];
  const unstaged = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (!item) continue;
    const x = item[0];
    const y = item[1];
    const filePath = item.slice(3);
    const untracked = x === "?" && y === "?";
    const entry = { path: filePath, status: untracked ? "??" : `${x}${y}` };
    if (untracked || y !== " ") unstaged.push(entry);
    if (x !== " " && !untracked) staged.push(entry);
    if (x === "R" || y === "R" || x === "C" || y === "C") index += 1;
  }
  return { staged, unstaged };
}

async function getGitStatus(workspace) {
  try {
    await ensureWorkspaceRepository(workspace);
  } catch (error) {
    if (String(error.message).includes("Open the repository root")) throw error;
    return { isRepository: false, branch: null, branches: [], staged: [], unstaged: [] };
  }
  const [{ stdout: branchOutput }, { stdout: branchList }, { stdout: status }] = await Promise.all([
    runGit(workspace, ["branch", "--show-current"]),
    runGit(workspace, ["branch", "--format=%(refname:short)"]),
    runGit(workspace, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
  ]);
  const files = parsePorcelainStatus(status);
  return {
    isRepository: true,
    branch: branchOutput.trim() || "HEAD (detached)",
    branches: branchList.split(/\r?\n/).filter(Boolean),
    ...files,
  };
}

ipcMain.handle("git:status", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  return getGitStatus(workspace);
});

ipcMain.handle("git:init", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  await runGit(workspace, ["init"]);
  return getGitStatus(workspace);
});

ipcMain.handle("git:stage", async (event, relativePath, stage) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  if (typeof stage !== "boolean") throw new Error("Invalid stage action");
  await ensureWorkspaceRepository(workspace);
  const safeRelativePath = assertRelativePath(relativePath);
  if (stage) {
    await runGit(workspace, ["--literal-pathspecs", "add", "-A", "--", safeRelativePath]);
  } else {
    try {
      await runGit(workspace, ["--literal-pathspecs", "restore", "--staged", "--", safeRelativePath]);
    } catch (error) {
      if (!String(error.message).includes("HEAD")) throw error;
      await runGit(workspace, ["--literal-pathspecs", "rm", "--cached", "--", safeRelativePath]);
    }
  }
  return getGitStatus(workspace);
});

ipcMain.handle("git:commit", async (event, message) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  if (typeof message !== "string" || !message.trim() || message.length > 5000) throw new Error("Enter a commit message (up to 5,000 characters)");
  await ensureWorkspaceRepository(workspace);
  await runGit(workspace, ["commit", "-m", message.trim()], { timeoutMs: 60000 });
  return getGitStatus(workspace);
});

ipcMain.handle("git:diff", async (event, relativePath, staged = false) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  if (typeof staged !== "boolean") throw new Error("Invalid diff type");
  await ensureWorkspaceRepository(workspace);
  const safeRelativePath = assertRelativePath(relativePath);
  const { stdout } = await runGit(workspace, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-color", ...(staged ? ["--cached"] : []), "--", safeRelativePath]);
  return stdout;
});

ipcMain.handle("git:history", async (event) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  await ensureWorkspaceRepository(workspace);
  const { stdout } = await runGit(workspace, ["log", "-n", "30", "--pretty=format:%H%x09%h%x09%an%x09%ad%x09%s", "--date=short"]);
  return stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const [hash, shortHash, author, date, ...subject] = line.split("\t");
    return { hash, shortHash, author, date, subject: subject.join("\t") };
  });
});

ipcMain.handle("git:branches:switch", async (event, branch) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  if (typeof branch !== "string" || !branch || branch.length > 255) throw new Error("Invalid branch name");
  await ensureWorkspaceRepository(workspace);
  const { stdout } = await runGit(workspace, ["branch", "--format=%(refname:short)"]);
  const branches = stdout.split(/\r?\n/).filter(Boolean);
  if (!branches.includes(branch)) throw new Error("Choose a local branch from the list");
  await runGit(workspace, ["switch", "--", branch]);
  return getGitStatus(workspace);
});

ipcMain.handle("git:remote", async (event, operation) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!workspace) throw new Error("Open a workspace first");
  if (operation !== "pull" && operation !== "push") throw new Error("Invalid Git operation");
  await ensureWorkspaceRepository(workspace);
  await runGit(workspace, operation === "pull" ? ["pull", "--ff-only"] : ["push"], { timeoutMs: 120000 });
  return getGitStatus(workspace);
});

ipcMain.handle("run:start", async (event, relativePath) => {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  const win = BrowserWindow.fromWebContents(event.sender);
  const workspace = win && workspaces.get(win);
  if (!win || !workspace) throw new Error("Open a workspace before running files");
  const filePath = await resolveWorkspacePath(workspace, relativePath);
  if (!(await fs.stat(filePath)).isFile()) throw new Error("Choose a file to run");

  const extension = path.extname(filePath).toLowerCase();
  let command;
  let args;
  if ([".js", ".mjs", ".cjs"].includes(extension)) {
    command = process.env.ENTROPY_NODE_PATH || "node";
    args = [filePath];
  } else if (extension === ".py") {
    command = process.platform === "win32" ? "python" : "python3";
    args = ["-u", filePath];
  } else if (extension === ".sh" && process.platform !== "win32") {
    command = "bash";
    args = [filePath];
  } else if (extension === ".go") {
    command = "go";
    args = ["run", filePath];
  } else {
    throw new Error("Run supports JavaScript, Python, Go, and shell scripts on POSIX systems");
  }

  const activeCount = [...runSessions.values()].filter((session) => session.win === win).length;
  if (activeCount >= 4) throw new Error("Stop a running process before starting another (maximum 4)");
  const id = randomUUID();
  const child = spawn(command, args, {
    cwd: workspace,
    env: { ...process.env, PYTHONUNBUFFERED: "1", FORCE_COLOR: "1" },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  runSessions.set(id, { child, win });
  const send = (type, stream, value) => {
    if (!win.isDestroyed()) win.webContents.send("run:event", { id, type, stream, value });
  };
  let outputBytes = 0;
  let outputLimitReached = false;
  const relay = (stream) => (data) => {
    outputBytes += data.length;
    if (outputBytes > 5 * 1024 * 1024) {
      if (!outputLimitReached) {
        outputLimitReached = true;
        send("error", stream, "Process output exceeded 5 MB; stopping it.");
        if (process.platform === "win32") child.kill("SIGTERM");
        else { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already exited */ } }
      }
      return;
    }
    send("data", stream, data.toString("utf8"));
  };
  child.stdout.on("data", relay("stdout"));
  child.stderr.on("data", relay("stderr"));
  child.on("error", (error) => send("error", "stderr", error.message));
  child.on("close", (code, signal) => {
    runSessions.delete(id);
    send("exit", "system", { code, signal });
  });
  return { id, filePath: path.relative(workspace, filePath).split(path.sep).join("/") };
});

function getRunSession(event, id) {
  if (!isTrustedSender(event)) throw new Error("Untrusted IPC sender");
  if (typeof id !== "string") throw new Error("Invalid process session");
  const session = runSessions.get(id);
  if (!session || session.win !== BrowserWindow.fromWebContents(event.sender)) throw new Error("Process session is unavailable");
  return session;
}

ipcMain.handle("run:input", (event, id, data) => {
  const { child } = getRunSession(event, id);
  if (typeof data !== "string" || data.length > 65536) throw new Error("Invalid process input");
  child.stdin.write(data);
});

ipcMain.handle("run:stop", (event, id) => {
  const { child } = getRunSession(event, id);
  if (process.platform === "win32") child.kill("SIGTERM");
  else { try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); } }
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
    const openWorkspace = workspaces.get(win);
    if (openWorkspace) aiTerminal.stopWorkspace(openWorkspace);
    lsp.stop(win);
    debug.stopWindow(win);
    windows.delete(win);
    workspaces.delete(win);
    for (const [id, session] of terminalSessions) {
      if (session.win === win) {
        if (process.platform === "win32") session.child.kill("SIGTERM");
        else { try { process.kill(-session.child.pid, "SIGTERM"); } catch { /* already exited */ } }
        terminalSessions.delete(id);
      }
    }
    for (const [id, session] of runSessions) {
      if (session.win === win) {
        if (process.platform === "win32") session.child.kill("SIGTERM");
        else { try { process.kill(-session.child.pid, "SIGTERM"); } catch { /* already exited */ } }
        runSessions.delete(id);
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

app.whenReady().then(async () => {
  try { await projectRegistry.load(path.join(app.getPath("userData"), "workspace-projects.json")); }
  catch (error) { console.error(`entropy.project event=registry_load_failed error=${error.name}`); }
  try { await workspaceProposals.load(path.join(app.getPath("userData"), "ai-file-proposals.json")); }
  catch (error) { console.error(`entropy.tools event=proposal_store_load_failed error=${error.name}`); }
  try { await aiTerminal.load(path.join(app.getPath("userData"), "ai-command-proposals.json")); }
  catch (error) { console.error(`entropy.tools event=command_proposal_store_load_failed error=${error.name}`); }
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("before-quit", () => {
  aiTerminal.shutdown();
  for (const win of windows) debug.stopWindow(win);
  for (const { child } of terminalSessions.values()) {
    if (process.platform === "win32") child.kill("SIGTERM");
    else { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already exited */ } }
  }
  terminalSessions.clear();
  for (const { child } of runSessions.values()) {
    if (process.platform === "win32") child.kill("SIGTERM");
    else { try { process.kill(-child.pid, "SIGTERM"); } catch { /* already exited */ } }
  }
  runSessions.clear();
});
