const { spawn } = require("node:child_process");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const sessions = new Map();
const supportedMethods = new Set([
  "textDocument/completion", "textDocument/hover", "textDocument/signatureHelp",
  "textDocument/definition", "textDocument/references", "textDocument/rename",
  "textDocument/documentSymbol", "textDocument/codeAction", "workspace/executeCommand",
]);

function createSession(win, workspace, serverKind) {
  const command = serverKind === "go" ? (process.env.ENTROPY_GOPLS_PATH || "gopls") : (process.env.ENTROPY_NODE_PATH || "node");
  const args = serverKind === "go"
    ? ["serve"]
    : [serverKind === "python" ? require.resolve("pyright/langserver.index.js") : require.resolve("typescript-language-server/lib/cli.mjs"), "--stdio"];
  const child = spawn(command, args, {
    cwd: workspace,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const session = { win, workspace, serverKind, child, buffer: Buffer.alloc(0), nextId: 1, pending: new Map(), documents: new Map(), initialized: null };
  if (!sessions.has(win)) sessions.set(win, new Map());
  sessions.get(win).set(serverKind, session);
  child.stdout.on("data", (chunk) => readMessages(session, chunk));
  child.stderr.on("data", (chunk) => {
    const message = chunk.toString().trim();
    if (message) win.webContents.send("lsp:log", message.slice(0, 2000));
  });
  child.on("error", (error) => failSession(session, serverKind === "go" && error.code === "ENOENT" ? new Error("gopls was not found. Install it with `go install golang.org/x/tools/gopls@latest` and ensure its install directory is on PATH.") : error));
  child.on("exit", (code) => failSession(session, new Error(`${serverKind === "go" ? "Go" : serverKind === "python" ? "Python" : "TypeScript"} language server exited${code === null ? "" : ` (${code})`}`)));
  return session;
}

function writeMessage(session, message) {
  if (session.child.stdin.destroyed) throw new Error("Language server is unavailable");
  const body = Buffer.from(JSON.stringify(message));
  session.child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  session.child.stdin.write(body);
}

function readMessages(session, chunk) {
  session.buffer = Buffer.concat([session.buffer, chunk]);
  while (session.buffer.length) {
    const boundary = session.buffer.indexOf("\r\n\r\n");
    if (boundary < 0) return;
    const header = session.buffer.subarray(0, boundary).toString("ascii");
    const lengthLine = header.split("\r\n").find((line) => /^Content-Length:/i.test(line));
    const length = Number(lengthLine?.split(":")[1]);
    if (!Number.isSafeInteger(length) || length < 0 || length > 16 * 1024 * 1024) return failSession(session, new Error("Invalid language server message"));
    if (session.buffer.length < boundary + 4 + length) return;
    const body = session.buffer.subarray(boundary + 4, boundary + 4 + length);
    session.buffer = session.buffer.subarray(boundary + 4 + length);
    let message;
    try { message = JSON.parse(body.toString("utf8")); } catch { continue; }
    if (message.id !== undefined && session.pending.has(message.id)) {
      const { resolve, reject } = session.pending.get(message.id);
      session.pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message || "Language server request failed"));
      else resolve(message.result);
    } else if (message.id !== undefined && message.method === "workspace/applyEdit") {
      const applied = applyWorkspaceEdit(session, message.params?.edit);
      writeMessage(session, { jsonrpc: "2.0", id: message.id, result: applied });
    } else if (message.id !== undefined && message.method) {
      const result = message.method === "workspace/configuration"
        ? (message.params?.items ?? []).map(() => ({}))
        : message.method === "workspace/workspaceFolders"
          ? [{ uri: pathToFileURL(session.workspace + path.sep).href, name: path.basename(session.workspace) }]
          : null;
      writeMessage(session, { jsonrpc: "2.0", id: message.id, result });
    } else if (message.method === "textDocument/publishDiagnostics") {
      const relativePath = [...session.documents].find(([, doc]) => doc.uri === message.params?.uri)?.[0];
      if (relativePath) session.win.webContents.send("lsp:diagnostics", { path: relativePath, diagnostics: message.params.diagnostics || [] });
    }
  }
}

function textOffset(text, position) {
  let offset = 0;
  for (let line = 0; line < position.line && offset < text.length; line += 1) {
    const next = text.indexOf("\n", offset);
    if (next < 0) return text.length;
    offset = next + 1;
  }
  return Math.min(text.length, offset + position.character);
}

function applyWorkspaceEdit(session, edit) {
  const groups = [];
  for (const [uri, edits] of Object.entries(edit?.changes ?? {})) groups.push({ uri, edits });
  for (const change of edit?.documentChanges ?? []) {
    if (!change.textDocument?.uri || !Array.isArray(change.edits)) return { applied: false, failureReason: "File operations are unsupported" };
    groups.push({ uri: change.textDocument.uri, edits: change.edits });
  }
  const updates = [];
  for (const group of groups) {
    const entry = [...session.documents].find(([, doc]) => doc.uri === group.uri);
    if (!entry) return { applied: false, failureReason: "Open the affected file before applying this action" };
    const [relativePath, document] = entry;
    let text = document.text;
    const replacements = group.edits.map((item) => ({ start: textOffset(text, item.range.start), end: textOffset(text, item.range.end), newText: item.newText }));
    replacements.sort((a, b) => b.start - a.start || b.end - a.end);
    for (const replacement of replacements) text = text.slice(0, replacement.start) + replacement.newText + text.slice(replacement.end);
    updates.push({ relativePath, document, text });
  }
  for (const update of updates) {
    update.document.text = update.text;
    update.document.version += 1;
    notify(session, "textDocument/didChange", { textDocument: { uri: update.document.uri, version: update.document.version }, contentChanges: [{ text: update.text }] });
    session.win.webContents.send("lsp:document-edit", { path: update.relativePath, text: update.text });
  }
  return { applied: true };
}

function request(session, method, params) {
  const id = session.nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pending.delete(id);
      reject(new Error(`Language server timed out: ${method}`));
    }, 15000);
    session.pending.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value); },
      reject: (error) => { clearTimeout(timer); reject(error); },
    });
    try { writeMessage(session, { jsonrpc: "2.0", id, method, params }); }
    catch (error) { clearTimeout(timer); session.pending.delete(id); reject(error); }
  });
}

function notify(session, method, params) {
  writeMessage(session, { jsonrpc: "2.0", method, params });
}

function failSession(session, error) {
  const windowSessions = sessions.get(session.win);
  if (windowSessions?.get(session.serverKind) !== session) return;
  windowSessions.delete(session.serverKind);
  if (windowSessions.size === 0) sessions.delete(session.win);
  clearSessionDiagnostics(session);
  for (const { reject } of session.pending.values()) reject(error);
  session.pending.clear();
  if (!session.win.isDestroyed()) session.win.webContents.send("lsp:error", error.message);
}

function clearSessionDiagnostics(session) {
  if (session.win.isDestroyed()) return;
  for (const relativePath of session.documents.keys()) session.win.webContents.send("lsp:diagnostics", { path: relativePath, diagnostics: [] });
}

async function start(win, workspace, serverKind) {
  const existing = sessions.get(win)?.get(serverKind);
  if (existing) return existing.ready;
  const session = createSession(win, workspace, serverKind);
  session.ready = (async () => {
   try {
    const result = await request(session, "initialize", {
      processId: process.pid,
      clientInfo: { name: "Entropy", version: "0.1.0" },
      rootUri: pathToFileURL(workspace + path.sep).href,
      workspaceFolders: [{ uri: pathToFileURL(workspace + path.sep).href, name: path.basename(workspace) }],
      capabilities: {
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: true },
          completion: { completionItem: { snippetSupport: true, documentationFormat: ["markdown", "plaintext"] } },
          hover: { contentFormat: ["markdown", "plaintext"] },
          signatureHelp: { signatureInformation: { documentationFormat: ["markdown", "plaintext"] } },
          definition: {}, references: {}, rename: { prepareSupport: true }, documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ["quickfix", "refactor", "source"] } } },
        },
      },
    });
    notify(session, "initialized", {});
    session.initialized = result;
    return { capabilities: result?.capabilities ?? {} };
  } catch (error) {
     stop(win, serverKind);
     throw error;
   }
  })();
  return session.ready;
}

function stopSession(session) {
  const windowSessions = sessions.get(session.win);
  if (windowSessions?.get(session.serverKind) !== session) return;
  windowSessions.delete(session.serverKind);
  if (windowSessions.size === 0) sessions.delete(session.win);
  clearSessionDiagnostics(session);
  try { notify(session, "shutdown", null); notify(session, "exit", null); } catch { /* process is already closing */ }
  session.child.kill();
  for (const { reject } of session.pending.values()) reject(new Error("Language server stopped"));
  session.pending.clear();
}

function stop(win, serverKind) {
  for (const [kind, session] of [...(sessions.get(win) ?? [])]) if (!serverKind || kind === serverKind) stopSession(session);
}

function openDocument(win, relativePath, languageId, text, version, serverKind) {
  const session = sessions.get(win)?.get(serverKind);
  if (!session) throw new Error("Language server is not running");
  const absolutePath = path.resolve(session.workspace, relativePath);
  const relative = path.relative(session.workspace, absolutePath);
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("Document is outside the workspace");
  const uri = pathToFileURL(absolutePath).href;
  session.documents.set(relativePath, { uri, languageId, text, version });
  notify(session, "textDocument/didOpen", { textDocument: { uri, languageId, version, text } });
  return { uri };
}

function changeDocument(win, relativePath, text, version) {
  const session = sessions.get(win);
  const doc = session?.documents.get(relativePath);
  if (!doc) return;
  notify(session, "textDocument/didChange", { textDocument: { uri: doc.uri, version }, contentChanges: [{ text }] });
}

async function syncDocument(win, relativePath, languageId, text, serverKind) {
  const session = sessions.get(win)?.get(serverKind);
  if (!session) throw new Error("Language server is not running");
  await session.ready;
  const current = session.documents.get(relativePath);
  if (!current) return openDocument(win, relativePath, languageId, text, 1, serverKind);
  if (current.text === text) return;
  const version = current.version + 1;
  changeDocument(win, relativePath, text, version);
  current.text = text;
  current.version = version;
}

function closeMissing(win, keepPathsByServer) {
  for (const [serverKind, session] of sessions.get(win) ?? []) {
    const keepPaths = keepPathsByServer[serverKind] ?? new Set();
    for (const relativePath of session.documents.keys()) if (!keepPaths.has(relativePath)) closeDocument(win, relativePath, serverKind);
  }
}

function closeDocument(win, relativePath, serverKind) {
  const session = serverKind ? sessions.get(win)?.get(serverKind) : [...(sessions.get(win)?.values() ?? [])].find((item) => item.documents.has(relativePath));
  const doc = session?.documents.get(relativePath);
  if (!doc) return;
  notify(session, "textDocument/didClose", { textDocument: { uri: doc.uri } });
  session.documents.delete(relativePath);
  if (!win.isDestroyed()) win.webContents.send("lsp:diagnostics", { path: relativePath, diagnostics: [] });
}

async function execute(win, relativePath, method, params) {
  if (!supportedMethods.has(method)) throw new Error("Unsupported language server request");
  const session = [...(sessions.get(win)?.values() ?? [])].find((item) => item.documents.has(relativePath));
  const doc = session?.documents.get(relativePath);
  if (!session || !doc) throw new Error("Document is not open in the language server");
  const safeParams = params && typeof params === "object" ? { ...params } : {};
  if (method === "workspace/executeCommand" && !["_typescript.applyCodeActionCommand", "_typescript.applyRefactoring", "_typescript.organizeImports", "_typescript.applyFixAllCodeAction"].includes(safeParams.command)) throw new Error("Unsupported language server command");
  safeParams.textDocument = { ...(safeParams.textDocument || {}), uri: doc.uri };
  return request(session, method, safeParams);
}

module.exports = { start, stop, isRunning: (win, serverKind) => sessions.get(win)?.has(serverKind) ?? false, syncDocument, closeMissing, execute };
