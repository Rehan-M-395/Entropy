const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("entropy", Object.freeze({
  openWorkspace: () => ipcRenderer.invoke("workspace:open"),
  listDirectory: (relativePath = ".") => ipcRenderer.invoke("workspace:list-directory", relativePath),
  readFile: (relativePath) => ipcRenderer.invoke("workspace:read-file", relativePath),
  writeFile: (relativePath, content) => ipcRenderer.invoke("workspace:write-file", relativePath, content),
  createEntry: (relativePath, kind) => ipcRenderer.invoke("workspace:create", relativePath, kind),
  renameEntry: (relativePath, newName) => ipcRenderer.invoke("workspace:rename", relativePath, newName),
  deleteEntry: (relativePath) => ipcRenderer.invoke("workspace:delete", relativePath),
  searchWorkspace: (query, caseSensitive) => ipcRenderer.invoke("search:workspace", query, caseSensitive),
  replaceWorkspace: (query, replacement, caseSensitive) => ipcRenderer.invoke("search:replace", query, replacement, caseSensitive),
  startTerminal: (columns, rows) => ipcRenderer.invoke("terminal:start", columns, rows),
  writeTerminal: (id, data) => ipcRenderer.invoke("terminal:write", id, data),
  closeTerminal: (id) => ipcRenderer.invoke("terminal:close", id),
  onTerminalEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("terminal:event", listener);
    return () => ipcRenderer.removeListener("terminal:event", listener);
  },
}));
