const path = require("node:path");
const { spawn } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const OUTPUT_LIMIT = 256 * 1024;
const PROCESS_LIMIT = 4;
const SENSITIVE_ENV = /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE.?KEY|API.?KEY|AUTH|(?:URL|URI)$)/i;
const SECRET_TEXT = /(\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|database_url|redis_url)\b\s*[=:]\s*|\bauthorization\s*:\s*bearer\s+|\bbearer\s+)([^\s,;]+)/gi;

function redact(text) {
  return String(text).replace(SECRET_TEXT, "$1[REDACTED]").replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED]").replace(/\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]");
}

function safeAutoCommand(command) {
  const normalized = command.trim().replace(/\s+/g, " ");
  return normalized === "pwd";
}

function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

class AITerminalManager {
  constructor({ fsPromises, spawnProcess = spawn, idFactory = randomUUID, now = Date.now, platform = process.platform, outputLimit = OUTPUT_LIMIT, processLimit = PROCESS_LIMIT, onEvent = () => {} } = {}) {
    this.fs = fsPromises || require("node:fs/promises");
    this.spawnProcess = spawnProcess;
    this.idFactory = idFactory;
    this.now = now;
    this.platform = platform;
    this.outputLimit = outputLimit;
    this.processLimit = processLimit;
    this.onEvent = onEvent;
    this.proposals = new Map();
    this.processes = new Map();
    this.storageFile = null;
  }

  async load(storageFile) {
    this.storageFile = storageFile;
    try {
      const entries = JSON.parse(await this.fs.readFile(storageFile, "utf8"));
      if (Array.isArray(entries)) for (const entry of entries) {
        if (entry?.id && entry.status === "pending" && entry.workspace && entry.command) this.proposals.set(entry.id, entry);
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  async persist() {
    if (!this.storageFile) return;
    await this.fs.mkdir(path.dirname(this.storageFile), { recursive: true });
    const temporary = `${this.storageFile}.${this.idFactory()}.tmp`;
    await this.fs.writeFile(temporary, JSON.stringify([...this.proposals.values()].filter((item) => item.status === "pending")), { mode: 0o600 });
    await this.fs.rename(temporary, this.storageFile);
  }

  async resolveWorkingDirectory(workspace, relative = ".") {
    if (typeof relative !== "string" || !relative || path.isAbsolute(relative) || path.win32.isAbsolute(relative)
      || relative.split(/[\\/]+/).some((part) => part === ".." || part === "")) {
      if (relative !== ".") throw new Error("Working directory must be relative to the active workspace");
    }
    const root = await this.fs.realpath(workspace);
    let current = root;
    if (relative !== ".") for (const segment of relative.split(/[\\/]+/)) {
      current = path.join(current, segment);
      const stat = await this.fs.lstat(current);
      if (stat.isSymbolicLink()) throw new Error("Symbolic links are not allowed in command working directories");
      if (!stat.isDirectory()) throw new Error(`Working directory is not a directory: ${relative}`);
      const real = await this.fs.realpath(current);
      if (!isWithin(root, real)) throw new Error("Working directory is outside the active workspace");
      current = real;
    }
    const stat = await this.fs.stat(current);
    if (!stat.isDirectory() || !isWithin(root, current)) throw new Error("Invalid command working directory");
    return { root, cwd: current, relative: relative === "." ? "." : relative.replaceAll("\\", "/") };
  }

  async propose(workspace, input, mode = "ask", conversationId) {
    if (!input || typeof input.command !== "string" || !input.command.trim() || input.command.length > 20000) throw new Error("Command must contain 1–20000 characters");
    const timeout = input.timeout ?? 120000;
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 900000) throw new Error("Timeout must be between 1000 and 900000 milliseconds");
    const location = await this.resolveWorkingDirectory(workspace, input.working_directory ?? ".");
    const proposal = { id: this.idFactory(), command: input.command, workspace: location.root, cwd: location.cwd, working_directory: location.relative, timeout, conversation_id: conversationId, status: "pending", created_at: new Date(this.now()).toISOString() };
    this.proposals.set(proposal.id, proposal);
    this.prune();
    await this.persist();
    if (mode === "auto" && safeAutoCommand(proposal.command)) return this.accept(proposal.id, workspace);
    return this.view(proposal, false);
  }

  prune() {
    const terminal = [...this.proposals.values()].filter((item) => item.status !== "pending" && item.status !== "running").sort((a, b) => a.created_at.localeCompare(b.created_at));
    while (this.proposals.size > 100 && terminal.length) {
      const oldest = terminal.shift();
      this.proposals.delete(oldest.id);
      if (oldest.process_id) this.processes.delete(oldest.process_id);
    }
  }

  view(item, includeCommand = true) {
    const { id, command, working_directory, status, created_at, process_id, stdout, stderr, exit_code, error } = item;
    return { proposal_id: id, ...(includeCommand ? { command } : {}), working_directory, status, created_at, conversation_id: item.conversation_id, process_id, stdout: redact(stdout || ""), stderr: redact(stderr || ""), exit_code, error };
  }

  getProposal(id, workspace) {
    const proposal = this.proposals.get(id);
    if (!proposal || proposal.workspace !== path.resolve(workspace)) throw new Error("Command proposal not found in the active workspace");
    return proposal;
  }

  async accept(id, workspace) {
    const proposal = this.getProposal(id, workspace);
    if (proposal.status !== "pending") throw new Error("Command proposal is no longer pending");
    const current = await this.fs.realpath(workspace);
    if (current !== proposal.workspace) throw new Error("Command proposal belongs to a different workspace");
    const location = await this.resolveWorkingDirectory(workspace, proposal.working_directory);
    if (location.cwd !== proposal.cwd) throw new Error("Command working directory changed after proposal");
    if ([...this.processes.values()].filter((process) => process.status === "running" && process.workspace === current).length >= this.processLimit) throw new Error("The AI command process limit has been reached");
    proposal.status = "running";
    proposal.stdout = "";
    proposal.stderr = "";
    proposal.stdout_cursor = 0;
    proposal.stderr_cursor = 0;
    proposal.stdout_total = 0;
    proposal.stderr_total = 0;
    const idValue = this.idFactory();
    const safeEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !SENSITIVE_ENV.test(key)));
    const shell = this.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "/bin/sh";
    const args = this.platform === "win32" ? ["/d", "/s", "/c", proposal.command] : ["-c", proposal.command];
    const child = this.spawnProcess(shell, args, { cwd: proposal.cwd, env: safeEnv, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, detached: this.platform !== "win32" });
    const processInfo = { id: idValue, child, proposal, workspace: current, cwd: proposal.cwd, command: proposal.command, created_at: proposal.created_at, status: "running", exit_code: null, timer: null };
    this.processes.set(idValue, processInfo);
    proposal.process_id = idValue;
    const capture = (stream, chunk) => {
      const text = redact(chunk.toString("utf8"));
      const dataKey = stream;
      const totalKey = `${stream}_total`;
      proposal[totalKey] += Buffer.byteLength(text);
      const room = Math.max(0, this.outputLimit - Buffer.byteLength(proposal[stream]));
      if (room) proposal[stream] += Buffer.from(text).subarray(0, room).toString("utf8");
      if (proposal[totalKey] > this.outputLimit) proposal[`${stream}_truncated`] = true;
      this.onEvent({ workspace: current, process_id: idValue, proposal_id: proposal.id, stream, value: redact(text), status: proposal.status });
    };
    child.stdout.on("data", (chunk) => capture("stdout", chunk));
    child.stderr.on("data", (chunk) => capture("stderr", chunk));
    child.once("error", (error) => {
      proposal.status = "failed"; proposal.error = redact(error.message); processInfo.status = "failed";
      this.onEvent({ workspace: current, process_id: idValue, proposal_id: proposal.id, status: "failed", error: proposal.error });
    });
    child.once("close", (code, signal) => {
      if (proposal.status === "running") proposal.status = signal ? "stopped" : "completed";
      proposal.exit_code = code;
      processInfo.status = proposal.status; processInfo.exit_code = code;
      clearTimeout(processInfo.timer);
      void this.persist().catch(() => {});
      this.onEvent({ workspace: current, process_id: idValue, proposal_id: proposal.id, status: proposal.status, exit_code: code });
    });
    processInfo.timer = setTimeout(() => this.stop(idValue, workspace, "timeout"), proposal.timeout);
    processInfo.timer.unref?.();
    this.onEvent({ workspace: current, process_id: idValue, proposal_id: proposal.id, status: "running" });
    await this.persist();
    await new Promise((resolve) => setTimeout(resolve, 100));
    proposal.stdout_cursor = proposal.stdout.length;
    proposal.stderr_cursor = proposal.stderr.length;
    return this.view(proposal);
  }

  async reject(id, workspace) {
    const proposal = this.getProposal(id, workspace);
    if (proposal.status !== "pending") throw new Error("Command proposal is no longer pending");
    proposal.status = "rejected";
    await this.persist();
    return this.view(proposal);
  }

  list(workspace) {
    const root = path.resolve(workspace);
    return [...this.proposals.values()].filter((proposal) => proposal.workspace === root).map((proposal) => this.view(proposal));
  }

  getOutput(id, workspace) {
    const processInfo = this.processes.get(id);
    if (!processInfo || processInfo.workspace !== path.resolve(workspace)) throw new Error("AI process not found in the active workspace");
    const proposal = processInfo.proposal;
    const stdout = proposal.stdout.slice(proposal.stdout_cursor);
    const stderr = proposal.stderr.slice(proposal.stderr_cursor);
    proposal.stdout_cursor = proposal.stdout.length;
    proposal.stderr_cursor = proposal.stderr.length;
    return { process_id: id, stdout: redact(stdout), stderr: redact(stderr), status: processInfo.status, exit_code: processInfo.exit_code, stdout_truncated: Boolean(proposal.stdout_truncated), stderr_truncated: Boolean(proposal.stderr_truncated) };
  }

  async input(id, workspace, value) {
    const processInfo = this.processes.get(id);
    if (!processInfo || processInfo.workspace !== path.resolve(workspace) || processInfo.status !== "running") throw new Error("AI process is not running in the active workspace");
    if (typeof value !== "string" || value.length > 65536) throw new Error("Invalid command input");
    processInfo.child.stdin.write(value);
    return { process_id: id, status: "running" };
  }

  async stop(id, workspace, reason = "stopped") {
    const processInfo = this.processes.get(id);
    if (!processInfo || processInfo.workspace !== path.resolve(workspace)) throw new Error("AI process not found in the active workspace");
    if (processInfo.status !== "running") return { process_id: id, stopped: false, status: processInfo.status };
    processInfo.proposal.status = reason;
    if (this.platform === "win32") this.killWindowsTree(processInfo.child);
    else { try { process.kill(-processInfo.child.pid, "SIGTERM"); } catch { processInfo.child.kill("SIGTERM"); } }
    return { process_id: id, stopped: true, status: reason };
  }

  shutdown() {
    for (const processInfo of this.processes.values()) if (processInfo.status === "running") {
      clearTimeout(processInfo.timer);
      if (this.platform === "win32") this.killWindowsTree(processInfo.child);
      else { try { process.kill(-processInfo.child.pid, "SIGTERM"); } catch { processInfo.child.kill("SIGTERM"); } }
      processInfo.status = "stopped";
      processInfo.proposal.status = "stopped";
    }
  }

  stopWorkspace(workspace) {
    const root = path.resolve(workspace);
    for (const [id, item] of this.processes) if (item.workspace === root && item.status === "running") {
      void this.stop(id, workspace, "stopped").catch(() => {});
    }
  }

  killWindowsTree(child) {
    child.kill("SIGTERM");
    if (Number.isInteger(child.pid)) {
      try { this.spawnProcess("taskkill", ["/pid", String(child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" }).unref?.(); }
      catch { /* the direct child has already received termination */ }
    }
  }
}

module.exports = { AITerminalManager, redact, safeAutoCommand, OUTPUT_LIMIT, PROCESS_LIMIT };
