import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { editor as MonacoEditor } from "monaco-editor";
import {
  ChevronDown, ChevronRight, Code2, File, FilePlus2, Folder, FolderOpen,
  FolderPlus, PanelLeftClose, RefreshCw, Save, Search as SearchIcon, X,
  Terminal as TerminalIcon,
} from "lucide-react";
const Editor = lazy(() => import("@monaco-editor/react"));
const TerminalPanel = lazy(() => import("../components/TerminalPanel"));
const SearchPanel = lazy(() => import("../components/SearchPanel"));

type Entry = { name: string; kind: "file" | "directory" | "blocked" };
type FileTab = { path: string; content: string; savedContent: string };
type CursorPosition = { line: number; column: number };
type EntryDialog =
  | { mode: "create"; parentPath: string; kind: "file" | "directory" }
  | { mode: "rename"; entryPath: string; currentName: string };
type TreeNodeProps = {
  entry: Entry;
  parentPath: string;
  depth: number;
  expanded: Set<string>;
  childrenByPath: Record<string, Entry[]>;
  activePath: string | null;
  onToggle(path: string): void;
  onOpen(path: string): void;
  onCreate(path: string, kind: "file" | "directory"): void;
  onRename(path: string, currentName: string): void;
  onDelete(path: string): void;
};

const joinPath = (parent: string, name: string) => parent ? `${parent}/${name}` : name;
const languageFor = (filePath: string) => {
  const extension = filePath.split(".").pop()?.toLowerCase();
  const languages: Record<string, string> = {
    ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
    mjs: "javascript", cjs: "javascript", json: "json", css: "css", scss: "scss",
    html: "html", md: "markdown", py: "python", rs: "rust", go: "go", java: "java",
    c: "c", h: "c", cpp: "cpp", hpp: "cpp", sh: "shell", yml: "yaml", yaml: "yaml",
    xml: "xml", sql: "sql", toml: "ini",
  };
  return extension ? languages[extension] ?? "plaintext" : "plaintext";
};

function TreeNode(props: TreeNodeProps) {
  const { entry, parentPath, depth, expanded, childrenByPath, activePath } = props;
  const relativePath = joinPath(parentPath, entry.name);
  const isDirectory = entry.kind === "directory";
  const isExpanded = expanded.has(relativePath);
  return (
    <>
      <div
        className={`tree-row ${activePath === relativePath ? "selected" : ""}`}
        style={{ paddingLeft: `${10 + depth * 14}px` }}
        onClick={() => isDirectory ? props.onToggle(relativePath) : entry.kind === "file" && props.onOpen(relativePath)}
        title={entry.kind === "blocked" ? "Symbolic link outside this workspace" : relativePath}
      >
        {isDirectory ? (isExpanded ? <ChevronDown /> : <ChevronRight />) : <span className="tree-indent" />}
        {entry.kind === "blocked" ? <File className="muted-icon" /> : isDirectory ? (isExpanded ? <FolderOpen /> : <Folder />) : <File />}
        <span className="tree-label">{entry.name}</span>
        {isDirectory && <span className="tree-actions">
          <button title="New file" onClick={(event) => { event.stopPropagation(); props.onCreate(relativePath, "file"); }}><FilePlus2 /></button>
          <button title="New folder" onClick={(event) => { event.stopPropagation(); props.onCreate(relativePath, "directory"); }}><FolderPlus /></button>
        </span>}
        {entry.kind !== "blocked" && <span className="tree-actions row-actions">
          <button title="Rename" onClick={(event) => { event.stopPropagation(); props.onRename(relativePath, entry.name); }}>…</button>
          <button title="Delete" onClick={(event) => { event.stopPropagation(); props.onDelete(relativePath); }}><X /></button>
        </span>}
      </div>
      {isDirectory && isExpanded && (childrenByPath[relativePath] ?? []).map((child) => (
        <TreeNode key={joinPath(relativePath, child.name)} {...props} entry={child} parentPath={relativePath} depth={depth + 1} />
      ))}
    </>
  );
}

export default function IDELayout() {
  const [workspace, setWorkspace] = useState<{ path: string; name: string } | null>(null);
  const [rootEntries, setRootEntries] = useState<Entry[]>([]);
  const [childrenByPath, setChildrenByPath] = useState<Record<string, Entry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [tabs, setTabs] = useState<FileTab[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [activeSidebar, setActiveSidebar] = useState<"explorer" | "search">("explorer");
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1 });
  const [pendingReveal, setPendingReveal] = useState<{ path: string; line: number; column: number } | null>(null);
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const [entryDialog, setEntryDialog] = useState<EntryDialog | null>(null);
  const [entryName, setEntryName] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);

  const activeTab = useMemo(() => tabs.find((tab) => tab.path === activePath) ?? null, [tabs, activePath]);
  const isDirty = (tab: FileTab) => tab.content !== tab.savedContent;

  const refreshDirectory = useCallback(async (directoryPath = ".") => {
    try {
      const entries = await window.entropy.listDirectory(directoryPath);
      entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1);
      if (directoryPath === ".") setRootEntries(entries);
      else setChildrenByPath((current) => ({ ...current, [directoryPath]: entries }));
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not read this directory");
    }
  }, []);

  const chooseWorkspace = useCallback(async () => {
    if (tabs.some(isDirty) && !window.confirm("Discard unsaved changes before opening another workspace?")) return;
    setError(null);
    try {
      const selected = await window.entropy.openWorkspace();
      if (!selected) return;
      setWorkspace(selected);
      setTabs([]);
      setActivePath(null);
      setExpanded(new Set());
      setChildrenByPath({});
      await refreshDirectory(".");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not open workspace");
    }
  }, [refreshDirectory, tabs]);

  const openFile = async (filePath: string) => {
    const existing = tabs.find((tab) => tab.path === filePath);
    if (existing) { setActivePath(filePath); return; }
    setBusy(true);
    setError(null);
    try {
      const content = await window.entropy.readFile(filePath);
      setTabs((current) => [...current, { path: filePath, content, savedContent: content }]);
      setActivePath(filePath);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not open file");
    } finally {
      setBusy(false);
    }
  };

  const saveTab = useCallback(async (tab: FileTab) => {
    try {
      await window.entropy.writeFile(tab.path, tab.content);
      setTabs((current) => current.map((item) => item.path === tab.path ? { ...item, savedContent: tab.content } : item));
      setError(null);
      const parent = tab.path.includes("/") ? tab.path.slice(0, tab.path.lastIndexOf("/")) : ".";
      await refreshDirectory(parent === "." ? "." : parent);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save file");
    }
  }, [refreshDirectory]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (activeTab) void saveTab(activeTab);
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
        event.preventDefault();
        void chooseWorkspace();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, chooseWorkspace, saveTab]);

  useEffect(() => {
    if (!pendingReveal || pendingReveal.path !== activePath || !editorRef.current) return;
    const position = { lineNumber: pendingReveal.line, column: pendingReveal.column };
    editorRef.current.revealPositionInCenter(position);
    editorRef.current.setPosition(position);
    editorRef.current.focus();
    setPendingReveal(null);
  }, [activePath, pendingReveal]);

  const openSearchResult = async (filePath: string, line: number, column: number) => {
    await openFile(filePath);
    setActivePath(filePath);
    setPendingReveal({ path: filePath, line, column });
  };

  const updateAfterReplace = async (changedPaths: string[]) => {
    try {
      const changed = new Set(changedPaths);
      const updates = await Promise.all(tabs.filter((tab) => changed.has(tab.path)).map(async (tab) => ({ path: tab.path, content: await window.entropy.readFile(tab.path) })));
      setTabs((current) => current.map((tab) => {
        const update = updates.find((item) => item.path === tab.path);
        return update ? { ...tab, content: update.content, savedContent: update.content } : tab;
      }));
      await refreshExpanded();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not refresh replaced files");
    }
  };

  const toggleDirectory = async (directoryPath: string) => {
    if (expanded.has(directoryPath)) {
      setExpanded((current) => { const next = new Set(current); next.delete(directoryPath); return next; });
      return;
    }
    if (!childrenByPath[directoryPath]) await refreshDirectory(directoryPath);
    setExpanded((current) => new Set(current).add(directoryPath));
  };

  const createEntry = (parentPath: string, kind: "file" | "directory") => {
    setEntryName("");
    setDialogError(null);
    setEntryDialog({ mode: "create", parentPath, kind });
  };

  const renameEntry = (entryPath: string, currentName: string) => {
    setEntryName(currentName);
    setDialogError(null);
    setEntryDialog({ mode: "rename", entryPath, currentName });
  };

  const submitEntryDialog = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!entryDialog || !entryName.trim()) return;
    const name = entryName.trim();
    if (/[\\/]/.test(name) || name === "." || name === "..") {
      setDialogError("Use a single name without path separators.");
      return;
    }
    try {
      if (entryDialog.mode === "create") {
        const newPath = joinPath(entryDialog.parentPath === "." ? "" : entryDialog.parentPath, name);
        await window.entropy.createEntry(newPath, entryDialog.kind);
        await refreshDirectory(entryDialog.parentPath);
        setEntryDialog(null);
        if (entryDialog.kind === "file") await openFile(newPath);
      } else {
        const { entryPath } = entryDialog;
        await window.entropy.renameEntry(entryPath, name);
        const parent = entryPath.includes("/") ? entryPath.slice(0, entryPath.lastIndexOf("/")) : ".";
        const newPath = joinPath(parent === "." ? "" : parent, name);
        const replacePath = (value: string) => value === entryPath || value.startsWith(`${entryPath}/`)
          ? `${newPath}${value.slice(entryPath.length)}` : value;
        setTabs((current) => current.map((tab) => tab.path === entryPath || tab.path.startsWith(`${entryPath}/`)
          ? { ...tab, path: replacePath(tab.path) }
          : tab));
        setActivePath((current) => current ? replacePath(current) : current);
        setExpanded((current) => new Set([...current].map(replacePath)));
        setChildrenByPath((current) => Object.fromEntries(Object.entries(current).map(([key, value]) => [replacePath(key), value])));
        setEntryDialog(null);
        await refreshDirectory(parent);
      }
    } catch (reason) {
      setDialogError(reason instanceof Error ? reason.message : "Could not complete file operation");
    }
  };

  const deleteEntry = async (entryPath: string) => {
    if (!window.confirm(`Delete “${entryPath}”? This cannot be undone.`)) return;
    try {
      await window.entropy.deleteEntry(entryPath);
      const parent = entryPath.includes("/") ? entryPath.slice(0, entryPath.lastIndexOf("/")) : ".";
      await refreshDirectory(parent);
      setTabs((current) => current.filter((tab) => tab.path !== entryPath && !tab.path.startsWith(`${entryPath}/`)));
      setExpanded((current) => new Set([...current].filter((path) => path !== entryPath && !path.startsWith(`${entryPath}/`))));
      setChildrenByPath((current) => Object.fromEntries(Object.entries(current).filter(([path]) => path !== entryPath && !path.startsWith(`${entryPath}/`))));
      if (activePath === entryPath || activePath?.startsWith(`${entryPath}/`)) {
        setActivePath(tabs.find((tab) => tab.path !== entryPath && !tab.path.startsWith(`${entryPath}/`))?.path ?? null);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not delete entry");
    }
  };

  const refreshExpanded = async () => {
    await refreshDirectory(".");
    await Promise.all([...expanded].map((directory) => refreshDirectory(directory)));
  };

  if (!window.entropy) {
    return <div className="desktop-required"><Code2 /><h1>Entropy</h1><p>Launch the desktop app to work with local project files.</p></div>;
  }

  return (
    <div className="ide-shell">
      <header className="title-bar">
        <div className="brand"><span className="brand-mark"><Code2 /></span><strong>Entropy</strong><span className="title-separator">/</span><span className="project-name">{workspace?.name ?? "No workspace"}</span></div>
        <div className="title-actions"><span className="command-hint">Workspace editor</span><button title="Open workspace" onClick={() => void chooseWorkspace()}>Open Folder</button></div>
      </header>
      <div className="workbench">
        <aside className="activity-bar" aria-label="Activity bar">
          <button className={activeSidebar === "explorer" ? "activity-active" : ""} title="Explorer" onClick={() => { if (activeSidebar === "explorer") setSidebarOpen((open) => !open); else { setActiveSidebar("explorer"); setSidebarOpen(true); } }}><PanelLeftClose /></button>
          <button className={activeSidebar === "search" ? "activity-active" : ""} title="Search" onClick={() => { if (activeSidebar === "search") setSidebarOpen((open) => !open); else { setActiveSidebar("search"); setSidebarOpen(true); } }}><SearchIcon /></button>
          <button title="Source control (coming soon)" disabled><span className="activity-letter">⑂</span></button>
        </aside>
        {sidebarOpen && activeSidebar === "explorer" && <aside className="explorer-pane">
          <div className="pane-heading"><span>EXPLORER</span><div>
            <button title="New file at workspace root" disabled={!workspace} onClick={() => void createEntry(".", "file")}><FilePlus2 /></button>
            <button title="New folder at workspace root" disabled={!workspace} onClick={() => void createEntry(".", "directory")}><FolderPlus /></button>
            <button title="Refresh explorer" disabled={!workspace} onClick={() => void refreshExpanded()}><RefreshCw /></button>
          </div></div>
          <button className="workspace-heading" onClick={() => workspace ? void toggleDirectory(".") : void chooseWorkspace()}>
            {workspace ? (expanded.has(".") ? <ChevronDown /> : <ChevronRight />) : <ChevronRight />}
            <span>{workspace?.name ?? "OPEN FOLDER"}</span>
          </button>
          {!workspace && <div className="empty-explorer"><p>Open a folder to start working on a project.</p><button onClick={() => void chooseWorkspace()}>Open Folder</button></div>}
          {workspace && expanded.has(".") && <div className="tree-list">{rootEntries.map((entry) => <TreeNode key={entry.name} entry={entry} parentPath="" depth={0} expanded={expanded} childrenByPath={childrenByPath} activePath={activePath} onToggle={(path) => void toggleDirectory(path)} onOpen={(path) => void openFile(path)} onCreate={(path, kind) => void createEntry(path, kind)} onRename={(path, name) => void renameEntry(path, name)} onDelete={(path) => void deleteEntry(path)} />)}</div>}
        </aside>}
        {sidebarOpen && activeSidebar === "search" && <Suspense fallback={<aside className="explorer-pane"><div className="pane-heading">SEARCH</div></aside>}><SearchPanel key={workspace?.path ?? "no-workspace"} enabled={Boolean(workspace)} hasUnsavedFiles={tabs.some(isDirty)} onOpenResult={(path, line, column) => void openSearchResult(path, line, column)} onWorkspaceChanged={updateAfterReplace} /></Suspense>}
        <main className="editor-area">
          <div className="editor-tabs">
            {tabs.map((tab) => <button key={tab.path} className={`editor-tab ${activePath === tab.path ? "active" : ""}`} onClick={() => setActivePath(tab.path)} title={tab.path}>
              <File /><span>{tab.path.split("/").pop()}</span>{isDirty(tab) && <i className="dirty-dot" />}
              <span className="tab-close" role="button" aria-label={`Close ${tab.path}`} onClick={(event) => { event.stopPropagation(); if (isDirty(tab) && !window.confirm(`Discard unsaved changes to ${tab.path}?`)) return; setTabs((items) => items.filter((item) => item.path !== tab.path)); if (activePath === tab.path) setActivePath(tabs.find((item) => item.path !== tab.path)?.path ?? null); }}><X /></span>
            </button>)}
            {activeTab && <button className="save-button" title="Save (Ctrl+S)" onClick={() => void saveTab(activeTab)} disabled={!isDirty(activeTab)}><Save /></button>}
          </div>
          {activeTab ? <div className="monaco-host"><Suspense fallback={<div className="load-placeholder">Loading editor…</div>}><Editor key={activeTab.path} height="100%" path={activeTab.path} language={languageFor(activeTab.path)} theme="vs-dark" value={activeTab.content} onMount={(editor) => { editorRef.current = editor; const position = editor.getPosition(); if (position) setCursor({ line: position.lineNumber, column: position.column }); if (pendingReveal?.path === activeTab.path) { const target = { lineNumber: pendingReveal.line, column: pendingReveal.column }; editor.revealPositionInCenter(target); editor.setPosition(target); setPendingReveal(null); } editor.onDidChangeCursorPosition(({ position: next }) => setCursor({ line: next.lineNumber, column: next.column })); }} onChange={(value) => setTabs((items) => items.map((tab) => tab.path === activeTab.path ? { ...tab, content: value ?? "" } : tab))} options={{ minimap: { enabled: false }, fontSize: 14, automaticLayout: true, scrollBeyondLastLine: false, tabSize: 2, wordWrap: "off", renderLineHighlight: "all", padding: { top: 12 } }} /></Suspense></div>
            : <div className="welcome-state"><div className="welcome-mark"><Code2 /></div><h1>{workspace ? "Workspace ready" : "Welcome to Entropy"}</h1><p>{workspace ? "Choose a file from the Explorer to open it." : "Open a local folder to start editing files."}</p>{!workspace && <button onClick={() => void chooseWorkspace()}>Open Folder</button>}<div className="welcome-shortcuts"><span><kbd>Ctrl</kbd> + <kbd>S</kbd> Save file</span><span><kbd>Ctrl</kbd> + <kbd>O</kbd> Open folder from the title bar</span></div></div>}
          {busy && <div className="busy-indicator">Opening file…</div>}
          {error && <div className="error-banner" role="alert"><span>{error}</span><button onClick={() => setError(null)} aria-label="Dismiss error"><X /></button></div>}
          {entryDialog && <div className="dialog-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setEntryDialog(null); }}><form className="entry-dialog" role="dialog" aria-modal="true" aria-labelledby="entry-dialog-title" onSubmit={(event) => void submitEntryDialog(event)}>
            <h2 id="entry-dialog-title">{entryDialog.mode === "rename" ? "Rename" : `New ${entryDialog.kind}`}</h2>
            <label htmlFor="entry-name">Name</label>
            <input id="entry-name" autoFocus value={entryName} onChange={(event) => setEntryName(event.target.value)} placeholder={entryDialog.mode === "rename" ? entryDialog.currentName : "Enter a name"} />
            {dialogError && <p className="entry-dialog-error" role="alert">{dialogError}</p>}
            <div className="entry-dialog-actions"><button type="button" onClick={() => setEntryDialog(null)}>Cancel</button><button type="submit" disabled={!entryName.trim()}>{entryDialog.mode === "rename" ? "Rename" : "Create"}</button></div>
          </form></div>}
          {terminalMounted && <Suspense fallback={terminalOpen ? <div className="terminal-loading">Loading terminal…</div> : null}><TerminalPanel open={terminalOpen} enabled={Boolean(workspace)} onClose={() => setTerminalOpen(false)} /></Suspense>}
        </main>
      </div>
      <footer className="status-bar"><span><span className="status-dot" />{workspace?.name ?? "No workspace"}</span><span className="status-spacer" />{activeTab && <><span>{languageFor(activeTab.path)}</span><span>UTF-8</span><span>LF</span><span>Spaces: 2</span><span>Ln {cursor.line}, Col {cursor.column}</span></>}<button className={terminalOpen ? "terminal-status active" : "terminal-status"} onClick={() => { setTerminalMounted(true); setTerminalOpen((open) => !open); }}><TerminalIcon /> Terminal</button></footer>
    </div>
  );
}
