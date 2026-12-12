const { spawn } = require("node:child_process");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const sessions = new Map();

function nodeAdapterPath() {
  const candidates = [process.env.ENTROPY_JS_DEBUG_ADAPTER,
    "/snap/code/current/usr/share/code/resources/app/extensions/ms-vscode.js-debug/out/src/dapDebugServer.js",
    "/usr/share/code/resources/app/extensions/ms-vscode.js-debug/out/src/dapDebugServer.js",
    path.join(__dirname, "../vendor/js-debug/src/dapDebugServer.cjs")];
  return candidates.find((candidate) => candidate && fs.existsSync(candidate));
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]);
}

function parse(session, chunk) {
  session.buffer = Buffer.concat([session.buffer, chunk]);
  while (session.buffer.length) {
    const boundary = session.buffer.indexOf("\r\n\r\n");
    if (boundary < 0) return;
    const header = session.buffer.subarray(0, boundary).toString("ascii");
    const length = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1]);
    if (!Number.isSafeInteger(length) || length < 0 || length > 8 * 1024 * 1024) return stopSession(session, "Invalid DAP message");
    if (session.buffer.length < boundary + 4 + length) return;
    const data = session.buffer.subarray(boundary + 4, boundary + 4 + length);
    session.buffer = session.buffer.subarray(boundary + 4 + length);
    let message;
    try { message = JSON.parse(data.toString("utf8")); } catch { continue; }
    if (message.type === "response" && session.pending.has(message.request_seq)) {
      const wait = session.pending.get(message.request_seq);
      session.pending.delete(message.request_seq);
      clearTimeout(wait.timer);
      if (message.success) wait.resolve(message);
      else wait.reject(new Error(message.message || message.body?.error?.format || "Debug request failed"));
    } else if (message.type === "request") {
      send(session, { type: "response", request_seq: message.seq, command: message.command, success: false, message: "This debug adapter request is not supported by Entropy" });
    } else if (!session.win.isDestroyed()) session.win.webContents.send("debug:event", { id: session.id, message });
  }
}

function send(session, message) {
  const output = session.socket ?? session.child.stdin;
  if (!output || output.destroyed) throw new Error("Debug adapter is disconnected");
  output.write(frame(message));
}

function request(session, command, args = {}) {
  const seq = session.nextSeq++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { session.pending.delete(seq); reject(new Error(`Debug adapter timed out: ${command}`)); }, 20000);
    session.pending.set(seq, { resolve, reject, timer });
    try { send(session, { seq, type: "request", command, arguments: args }); }
    catch (error) { clearTimeout(timer); session.pending.delete(seq); reject(error); }
  });
}

function stopSession(session, reason = "Debug session ended") {
  if (sessions.get(session.id) !== session) return;
  session.closed = true;
  sessions.delete(session.id);
  for (const wait of session.pending.values()) { clearTimeout(wait.timer); wait.reject(new Error(reason)); }
  session.pending.clear();
  session.socket?.destroy();
  session.child.kill();
}

async function listenPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { const address = server.address(); server.close(() => resolve(address.port)); });
  });
}

async function connectAdapter(session, port) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (session.closed) throw new Error("Debug adapter failed to start");
    try {
      const socket = await new Promise((resolve, reject) => {
        const connection = net.createConnection({ host: "127.0.0.1", port });
        connection.once("connect", () => resolve(connection));
        connection.once("error", reject);
      });
      session.socket = socket;
      socket.on("data", (chunk) => parse(session, chunk));
      socket.on("close", () => stopSession(session));
      return;
    } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  throw new Error("Could not connect to Node.js debug adapter");
}

async function start(win, workspace, filePath, language) {
  const id = randomUUID();
  const session = { id, win, workspace, filePath, language, child: null, socket: null, buffer: Buffer.alloc(0), pending: new Map(), nextSeq: 1, closed: false };
  let command;
  let args;
  if (language === "node") {
    const adapter = nodeAdapterPath();
    if (!adapter) throw new Error("Node.js DAP adapter not found. Set ENTROPY_JS_DEBUG_ADAPTER to Microsoft’s dapDebugServer.js path or install the VS Code JavaScript debugger.");
    const port = await listenPort();
    command = process.env.ENTROPY_NODE_PATH || "node";
    args = [adapter, String(port), "127.0.0.1"];
    session.port = port;
  } else {
    command = process.env.ENTROPY_PYTHON_PATH || (process.platform === "win32" ? "python" : "python3");
    args = ["-m", "debugpy.adapter"];
  }
  session.child = spawn(command, args, { cwd: workspace, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  sessions.set(id, session);
  session.child.stdout.on("data", (chunk) => { if (language === "python") parse(session, chunk); else if (!win.isDestroyed()) win.webContents.send("debug:output", { id, text: chunk.toString() }); });
  session.child.stderr.on("data", (chunk) => { if (!win.isDestroyed()) win.webContents.send("debug:output", { id, text: chunk.toString() }); });
  session.child.on("error", (error) => stopSession(session, error.message));
  session.child.on("exit", () => { session.closed = true; stopSession(session); if (!win.isDestroyed()) win.webContents.send("debug:ended", { id }); });
  try {
    if (language === "node") await connectAdapter(session, session.port);
    await request(session, "initialize", { clientID: "entropy", adapterID: language === "node" ? "pwa-node" : "python", pathFormat: "path", linesStartAt1: true, columnsStartAt1: true, supportsVariableType: true, supportsEvaluateForHovers: true });
    return { id, filePath };
  } catch (error) { stopSession(session, error instanceof Error ? error.message : "Could not start debugger"); throw error; }
}

async function control(win, id, command, args) {
  const session = sessions.get(id);
  if (!session || session.win !== win) throw new Error("Debug session is unavailable");
  const allowed = new Set(["launch", "setBreakpoints", "configurationDone", "threads", "stackTrace", "scopes", "variables", "continue", "next", "stepIn", "stepOut", "pause", "evaluate", "disconnect"]);
  if (!allowed.has(command)) throw new Error("Unsupported debug command");
  if (JSON.stringify(args ?? {}).length > 256 * 1024) throw new Error("Debug request is too large");
  let safeArgs = args ?? {};
  if (command === "launch") {
    if (!args || typeof args !== "object") throw new Error("Invalid launch configuration");
    const programArgs = Array.isArray(args.args) && args.args.length <= 100 && args.args.every((item) => typeof item === "string" && item.length <= 4096) ? args.args : [];
    safeArgs = { name: session.language === "node" ? "Node.js" : "Python", program: session.filePath, cwd: session.workspace, args: programArgs, stopOnEntry: Boolean(args.stopOnEntry), justMyCode: true, type: session.language === "node" ? "pwa-node" : "python", request: "launch", console: "internalConsole" };
  }
  if (command === "setBreakpoints") {
    const sourcePath = args?.source?.path;
    if (typeof sourcePath !== "string" || path.resolve(sourcePath) !== session.filePath) throw new Error("Breakpoints must target the debugged workspace file");
  }
  if (command === "disconnect") {
    try { return await request(session, command, safeArgs); }
    finally { stopSession(session); }
  }
  return request(session, command, safeArgs);
}

function stopWindow(win) { for (const session of sessions.values()) if (session.win === win) stopSession(session); }

module.exports = { start, control, stopWindow };
