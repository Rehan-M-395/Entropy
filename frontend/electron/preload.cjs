const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("entropy", Object.freeze({
  openWorkspace: () => ipcRenderer.invoke("workspace:open"),
  restoreWorkspace: () => ipcRenderer.invoke("workspace:restore"),
  getProjectId: () => ipcRenderer.invoke("workspace:project-id"),
  syncLanguageServer: (documents) => ipcRenderer.invoke("lsp:sync", documents),
  languageServerRequest: (relativePath, method, params) => ipcRenderer.invoke("lsp:request", relativePath, method, params),
  onLanguageDiagnostics: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("lsp:diagnostics", listener);
    return () => ipcRenderer.removeListener("lsp:diagnostics", listener);
  },
  onLanguageServerError: (callback) => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on("lsp:error", listener);
    return () => ipcRenderer.removeListener("lsp:error", listener);
  },
  onLanguageDocumentEdit: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("lsp:document-edit", listener);
    return () => ipcRenderer.removeListener("lsp:document-edit", listener);
  },
  startDebug: (relativePath) => ipcRenderer.invoke("debug:start", relativePath),
  debugRequest: (id, command, args) => ipcRenderer.invoke("debug:request", id, command, args),
  onDebugEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("debug:event", listener);
    return () => ipcRenderer.removeListener("debug:event", listener);
  },
  onDebugOutput: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("debug:output", listener);
    return () => ipcRenderer.removeListener("debug:output", listener);
  },
  onDebugEnded: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("debug:ended", listener);
    return () => ipcRenderer.removeListener("debug:ended", listener);
  },
  saveEditorSession: (openFiles, activePath) => ipcRenderer.invoke("editor:save-session", openFiles, activePath),
  chooseSaveAsPath: (suggestedPath) => ipcRenderer.invoke("workspace:choose-save-as", suggestedPath),
  listDirectory: (relativePath = ".") => ipcRenderer.invoke("workspace:list-directory", relativePath),
  readFile: (relativePath) => ipcRenderer.invoke("workspace:read-file", relativePath),
  executeWorkspaceTool: (name, args, context) => ipcRenderer.invoke("agent:execute-tool", name, args, context),
  listWorkspaceProposals: () => ipcRenderer.invoke("agent:proposal:list"),
  acceptWorkspaceProposal: (proposalId) => ipcRenderer.invoke("agent:proposal:accept", proposalId),
  rejectWorkspaceProposal: (proposalId) => ipcRenderer.invoke("agent:proposal:reject", proposalId),
  listAICommandProposals: () => ipcRenderer.invoke("agent:command:list"),
  acceptAICommandProposal: (proposalId) => ipcRenderer.invoke("agent:command:accept", proposalId),
  rejectAICommandProposal: (proposalId) => ipcRenderer.invoke("agent:command:reject", proposalId),
  inputAICommand: (processId, value) => ipcRenderer.invoke("agent:command:input", processId, value),
  stopAICommand: (processId) => ipcRenderer.invoke("agent:command:stop", processId),
  onAICommandEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("agent:command-event", listener);
    return () => ipcRenderer.removeListener("agent:command-event", listener);
  },
  markWorkspaceProposalConflict: (proposalId, message) => ipcRenderer.invoke("agent:proposal:conflict", proposalId, message),
  onWorkspaceProposalApplied: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("workspace:proposal-applied", listener);
    return () => ipcRenderer.removeListener("workspace:proposal-applied", listener);
  },
  logToolEvent: (event) => ipcRenderer.send("agent:tool-log", event),
  writeFile: (relativePath, content) => ipcRenderer.invoke("workspace:write-file", relativePath, content),
  createEntry: (relativePath, kind) => ipcRenderer.invoke("workspace:create", relativePath, kind),
  renameEntry: (relativePath, newName) => ipcRenderer.invoke("workspace:rename", relativePath, newName),
  deleteEntry: (relativePath) => ipcRenderer.invoke("workspace:delete", relativePath),
  searchWorkspace: (query, caseSensitive) => ipcRenderer.invoke("search:workspace", query, caseSensitive),
  replaceWorkspace: (query, replacement, caseSensitive) => ipcRenderer.invoke("search:replace", query, replacement, caseSensitive),
  gitStatus: () => ipcRenderer.invoke("git:status"),
  gitInit: () => ipcRenderer.invoke("git:init"),
  gitStage: (relativePath, stage) => ipcRenderer.invoke("git:stage", relativePath, stage),
  gitCommit: (message) => ipcRenderer.invoke("git:commit", message),
  gitDiff: (relativePath, staged) => ipcRenderer.invoke("git:diff", relativePath, staged),
  gitHistory: () => ipcRenderer.invoke("git:history"),
  gitSwitchBranch: (branch) => ipcRenderer.invoke("git:branches:switch", branch),
  gitRemote: (operation) => ipcRenderer.invoke("git:remote", operation),
  startRun: (relativePath) => ipcRenderer.invoke("run:start", relativePath),
  writeRunInput: (id, data) => ipcRenderer.invoke("run:input", id, data),
  stopRun: (id) => ipcRenderer.invoke("run:stop", id),
  onRunEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("run:event", listener);
    return () => ipcRenderer.removeListener("run:event", listener);
  },
  startTerminal: (columns, rows) => ipcRenderer.invoke("terminal:start", columns, rows),
  writeTerminal: (id, data) => ipcRenderer.invoke("terminal:write", id, data),
  closeTerminal: (id) => ipcRenderer.invoke("terminal:close", id),
  onTerminalEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("terminal:event", listener);
    return () => ipcRenderer.removeListener("terminal:event", listener);
  },
  getSettings: () => ipcRenderer.invoke("settings:get"),
  updateSettings: (partial) => ipcRenderer.invoke("settings:update", partial),
  listExtensions: () => ipcRenderer.invoke("extensions:list"),
  installExtension: () => ipcRenderer.invoke("extensions:install"),
  uninstallExtension: (id) => ipcRenderer.invoke("extensions:uninstall", id),
}));
