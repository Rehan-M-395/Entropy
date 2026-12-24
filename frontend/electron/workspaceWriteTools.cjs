const defaultFs = require("node:fs/promises");
const fsConstants = require("node:fs").constants;
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function hashContent(content) {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function getRelativeSegments(relativePath, assertRelativePath, isSecretPath) {
  if (typeof relativePath !== "string" || !relativePath || path.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath)
    || relativePath.split(/[\\/]+/).some((part) => part === ".." || part === "")) {
    throw new Error("Path must stay inside the active workspace");
  }
  const safePath = assertRelativePath(relativePath).split(path.sep).join("/");
  if (safePath === ".") throw new Error("A file path inside the workspace is required");
  if (isSecretPath(safePath)) throw new Error("This path is excluded because it may contain credentials");
  return { safePath, segments: safePath.split("/") };
}

async function resolveProposalTarget(workspace, relativePath, {
  assertRelativePath,
  isSecretPath = () => false,
  fsPromises = defaultFs,
  allowMissingTarget = false,
} = {}) {
  if (typeof assertRelativePath !== "function") throw new Error("Workspace path validation is unavailable");
  const { safePath, segments } = getRelativeSegments(relativePath, assertRelativePath, isSecretPath);
  const root = await fsPromises.realpath(workspace);
  const filename = segments.pop();
  let current = root;
  let missingParent = false;
  for (const segment of segments) {
    const candidate = path.join(current, segment);
    if (missingParent) { current = candidate; continue; }
    let stat;
    try { stat = await fsPromises.lstat(candidate); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      missingParent = true;
      current = candidate;
      continue;
    }
    if (stat.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in workspace write paths: ${safePath}`);
    if (!stat.isDirectory()) throw new Error(`Parent path is not a directory: ${segment}`);
    current = await fsPromises.realpath(candidate);
    if (!isWithin(root, current)) throw new Error("Path is outside the active workspace");
  }
  const target = path.join(current, filename);
  if (!isWithin(root, target)) throw new Error("Path is outside the active workspace");
  try {
    const stat = await fsPromises.lstat(target);
    if (!allowMissingTarget) return { root, target, safePath, targetStat: stat };
    throw new Error(`File already exists: ${safePath}`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { root, target, safePath, targetStat: null };
  }
}

async function verifyWorkspace(workspace, expectedRoot, fsPromises) {
  const root = await fsPromises.realpath(workspace);
  if (root !== expectedRoot) throw new Error("This proposal belongs to a different workspace");
  return root;
}

async function inspectExistingFile(workspace, proposal, options) {
  const { fsPromises = defaultFs } = options;
  const root = await fsPromises.realpath(workspace);
  if (proposal.workspace && root !== proposal.workspace) throw new Error("This proposal belongs to a different workspace");
  const resolved = await resolveProposalTarget(workspace, proposal.path, { ...options, allowMissingTarget: false });
  if (!resolved.targetStat) throw new Error(`File does not exist: ${proposal.path}`);
  if (resolved.targetStat.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in workspace write paths: ${proposal.path}`);
  if (!resolved.targetStat.isFile()) throw new Error(`Path is not a file: ${proposal.path}`);
  const real = await fsPromises.realpath(resolved.target);
  if (!isWithin(resolved.root, real)) throw new Error("Path is outside the active workspace");
  const content = await fsPromises.readFile(real, "utf8");
  if (content.includes("\u0000")) throw new Error("Binary files cannot be edited as text");
  return { ...resolved, root, content, hash: hashContent(content), realTarget: real };
}

function proposalView(proposal) {
  return {
    proposal_id: proposal.id,
    path: proposal.path,
    change_type: proposal.change_type,
    old_content: proposal.original_content,
    proposed_content: proposal.proposed_content,
    status: proposal.status,
    created_at: proposal.created_at,
    conversation_id: proposal.conversation_id,
    error: proposal.error,
  };
}

class WorkspaceProposalStore {
  constructor({ fsPromises = defaultFs, now = () => new Date().toISOString(), idFactory = randomUUID, storageFile = null } = {}) {
    this.fs = fsPromises;
    this.now = now;
    this.idFactory = idFactory;
    this.storageFile = storageFile;
    this.proposals = new Map();
    this.inFlight = new Set();
    this.persistQueue = Promise.resolve();
  }

  async load(storageFile = this.storageFile) {
    this.storageFile = storageFile;
    if (!storageFile) return;
    try {
      const parsed = JSON.parse(await this.fs.readFile(storageFile, "utf8"));
      if (!Array.isArray(parsed)) return;
      for (const proposal of parsed) {
        if (proposal && typeof proposal.id === "string" && typeof proposal.workspace === "string"
          && typeof proposal.path === "string" && ["created", "modified"].includes(proposal.change_type)
          && ["pending", "accepted", "rejected", "conflict", "failed"].includes(proposal.status)
          && typeof proposal.proposed_content === "string") this.proposals.set(proposal.id, proposal);
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }

  persist() {
    if (!this.storageFile) return Promise.resolve();
    const operation = this.persistQueue.catch(() => {}).then(async () => {
      const directory = path.dirname(this.storageFile);
      await this.fs.mkdir(directory, { recursive: true });
      const temporary = `${this.storageFile}.${randomUUID()}.tmp`;
      let handle;
      try {
        handle = await this.fs.open(temporary, "wx", 0o600);
        await handle.writeFile(JSON.stringify([...this.proposals.values()]), "utf8");
        await handle.sync();
        await handle.close();
        handle = null;
        await this.fs.rename(temporary, this.storageFile);
      } finally {
        await handle?.close();
        await this.fs.rm(temporary, { force: true }).catch(() => {});
      }
    });
    this.persistQueue = operation;
    return operation;
  }

  async proposeCreate(workspace, relativePath, content, options = {}) {
    if (typeof content !== "string") throw new Error("File content must be a string");
    const resolved = await resolveProposalTarget(workspace, relativePath, { ...options, fsPromises: this.fs, allowMissingTarget: true });
    if ([...this.proposals.values()].some((item) => item.workspace === resolved.root && item.path === resolved.safePath && item.status === "pending")) {
      throw new Error(`A pending proposal already exists for ${resolved.safePath}`);
    }
    const proposal = {
      id: this.idFactory(), workspace: resolved.root, path: resolved.safePath, change_type: "created",
      original_content: "", original_hash: null, proposed_content: content, status: "pending", created_at: this.now(),
      conversation_id: options.conversationId ?? null,
    };
    this.proposals.set(proposal.id, proposal);
    await this.persist();
    return proposalView(proposal);
  }

  async proposeEdit(workspace, relativePath, content, options = {}) {
    if (typeof content !== "string") throw new Error("File content must be a string");
    const inspected = await inspectExistingFile(workspace, { path: relativePath }, { ...options, fsPromises: this.fs });
    if ([...this.proposals.values()].some((item) => item.workspace === inspected.root && item.path === inspected.safePath && item.status === "pending")) {
      throw new Error(`A pending proposal already exists for ${inspected.safePath}`);
    }
    const proposal = {
      id: this.idFactory(), workspace: inspected.root, path: inspected.safePath, change_type: "modified",
      original_content: inspected.content, original_hash: inspected.hash, proposed_content: content,
      original_mtime_ms: inspected.targetStat.mtimeMs, original_size: inspected.targetStat.size,
      status: "pending", created_at: this.now(), conversation_id: options.conversationId ?? null,
    };
    this.proposals.set(proposal.id, proposal);
    await this.persist();
    return proposalView(proposal);
  }

  get(id, workspace) {
    const proposal = this.proposals.get(id);
    if (!proposal) throw new Error("Proposal was not found");
    if (path.resolve(proposal.workspace) !== path.resolve(workspace)) throw new Error("This proposal belongs to a different workspace");
    return proposalView(proposal);
  }

  list(workspace) {
    return [...this.proposals.values()]
      .filter((proposal) => path.resolve(proposal.workspace) === path.resolve(workspace))
      .map(proposalView);
  }

  async reject(id, workspace) {
    const proposal = this.proposals.get(id);
    if (!proposal || path.resolve(proposal.workspace) !== path.resolve(workspace)) throw new Error("Proposal was not found in this workspace");
    if (proposal.status !== "pending") throw new Error(`Proposal is already ${proposal.status}`);
    proposal.status = "rejected";
    await this.persist();
    return proposalView(proposal);
  }

  async markConflict(id, workspace, message) {
    const proposal = this.proposals.get(id);
    if (!proposal || path.resolve(proposal.workspace) !== path.resolve(workspace)) throw new Error("Proposal was not found in this workspace");
    if (proposal.status !== "pending") throw new Error(`Proposal is already ${proposal.status}`);
    proposal.status = "conflict";
    proposal.error = message || "The file changed after the proposal was created";
    await this.persist();
    return proposalView(proposal);
  }

  async accept(id, workspace, options = {}) {
    const proposal = this.proposals.get(id);
    if (!proposal || path.resolve(proposal.workspace) !== path.resolve(workspace)) throw new Error("Proposal was not found in this workspace");
    if (proposal.status !== "pending") throw new Error(`Proposal is already ${proposal.status}`);
    if (this.inFlight.has(id)) throw new Error("Proposal is already being applied");
    this.inFlight.add(id);
    try {
      const config = { ...options, fsPromises: this.fs };
      const root = await verifyWorkspace(workspace, proposal.workspace, this.fs);
      const guards = { ...options, fsPromises: this.fs, allowMissingTarget: false };
      const resolved = await resolveProposalTarget(workspace, proposal.path, guards);
      let fileInfo;
      if (proposal.change_type === "created") {
        if (resolved.targetStat) {
          proposal.status = "conflict";
          proposal.error = "A file now exists at this path";
          throw new Error(proposal.error);
        }
        fileInfo = await createWorkspaceFile(workspace, proposal.path, proposal.proposed_content, config);
      } else {
        const current = await inspectExistingFile(workspace, proposal, config);
        if (current.hash !== proposal.original_hash) {
          proposal.status = "conflict";
          proposal.error = "The file changed after this proposal was created. Review a fresh proposal before applying it.";
          throw new Error(proposal.error);
        }
        fileInfo = await atomicReplaceFile(root, proposal.path, proposal.proposed_content, proposal.original_hash, config);
      }
      proposal.status = "accepted";
      await this.persist();
      return { ...proposalView(proposal), ...fileInfo, applied: true };
    } catch (error) {
      if (proposal.status === "pending") {
        proposal.status = error.code === "EEXIST" ? "conflict" : "failed";
        proposal.error = error.message || "Proposal could not be applied";
      }
      await this.persist();
      throw error;
    } finally {
      this.inFlight.delete(id);
    }
  }
}

async function atomicReplaceFile(workspace, relativePath, content, expectedHash, options = {}) {
  const fsPromises = options.fsPromises || defaultFs;
  const current = await inspectExistingFile(workspace, { path: relativePath }, options);
  if (current.hash !== expectedHash) throw new Error("The file changed after this proposal was created");
  const temporary = path.join(path.dirname(current.realTarget), `.${path.basename(current.realTarget)}.${randomUUID()}.entropy-tmp`);
  let handle;
  try {
    handle = await fsPromises.open(temporary, "wx", current.targetStat.mode & 0o777);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    const rechecked = await inspectExistingFile(workspace, { path: relativePath }, options);
    if (rechecked.hash !== expectedHash || rechecked.realTarget !== current.realTarget) {
      throw new Error("The file changed after this proposal was created");
    }
    await fsPromises.rename(temporary, current.realTarget);
  } finally {
    await handle?.close();
    await fsPromises.rm(temporary, { force: true }).catch(() => {});
  }
  const stat = await fsPromises.stat(current.realTarget);
  return { updated: true, path: current.safePath, size_bytes: Buffer.byteLength(content, "utf8"), line_count: content.split(/\r?\n/).length, modified_at: stat.mtime.toISOString() };
}

async function createWorkspaceFile(workspace, relativePath, content, options = {}) {
  if (typeof content !== "string") throw new Error("File content must be a string");
  const fsPromises = options.fsPromises || defaultFs;
  const resolved = await resolveProposalTarget(workspace, relativePath, { ...options, fsPromises, allowMissingTarget: true });
  let handle;
  try {
    const { segments } = getRelativeSegments(relativePath, options.assertRelativePath, options.isSecretPath || (() => false));
    segments.pop();
    let parent = resolved.root;
    for (const segment of segments) {
      const candidate = path.join(parent, segment);
      try { await fsPromises.mkdir(candidate); }
      catch (error) { if (error.code !== "EEXIST") throw error; }
      const stat = await fsPromises.lstat(candidate);
      if (stat.isSymbolicLink()) throw new Error(`Symbolic links are not allowed in workspace write paths: ${resolved.safePath}`);
      if (!stat.isDirectory()) throw new Error(`Parent path is not a directory: ${segment}`);
      parent = await fsPromises.realpath(candidate);
      if (!isWithin(resolved.root, parent)) throw new Error("Path is outside the active workspace");
    }
    // Re-resolve after creating parents so newly introduced links are rejected.
    const checked = await resolveProposalTarget(workspace, relativePath, { ...options, fsPromises, allowMissingTarget: true });
    if (checked.root !== resolved.root || checked.targetStat) throw new Error(`File already exists: ${resolved.safePath}`);
    handle = await fsPromises.open(checked.target, "wx", 0o666);
    await handle.writeFile(content, "utf8");
    const stat = await handle.stat();
    return { created: true, path: checked.safePath, size_bytes: Buffer.byteLength(content, "utf8"), line_count: content.split(/\r?\n/).length, modified_at: stat.mtime.toISOString() };
  } catch (error) {
    if (error.code === "EEXIST") throw new Error(`File already exists: ${resolved.safePath}`);
    throw error;
  } finally {
    await handle?.close();
  }
}

async function editWorkspaceFile(workspace, relativePath, content, options = {}) {
  if (typeof content !== "string") throw new Error("File content must be a string");
  const inspected = await inspectExistingFile(workspace, { path: relativePath }, options);
  return atomicReplaceFile(workspace, relativePath, content, inspected.hash, options);
}

module.exports = { WorkspaceProposalStore, createWorkspaceFile, editWorkspaceFile, resolveProposalTarget };
