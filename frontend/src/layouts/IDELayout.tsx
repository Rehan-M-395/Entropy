import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import type { editor as MonacoEditor } from "monaco-editor";
import type { EntropySettings, WorkspaceChangeProposal } from "../types/electron";
import { registerMonacoLsp } from "../lsp/monacoLsp";
import {
  Blocks, Bot, Bug, ChevronDown, ChevronRight, CircleAlert, Code2, File, FilePlus2, Folder, FolderOpen, Play,
  FolderPlus, GitBranch, PanelLeftClose, RefreshCw, Save, Search as SearchIcon, Replace as ReplaceIcon,
  Settings as SettingsIcon, X,
  Terminal as TerminalIcon,
} from "lucide-react";
const Editor = lazy(() => import("@monaco-editor/react"));
const TerminalPanel = lazy(() => import("../components/TerminalPanel"));
const SearchPanel = lazy(() => import("../components/SearchPanel"));
const GitPanel = lazy(() => import("../components/GitPanel"));
const RunPanel = lazy(() => import("../components/RunPanel"));
const SettingsPanel = lazy(() => import("../components/SettingsPanel"));
const ExtensionsPanel = lazy(() => import("../components/ExtensionsPanel"));
const DebugPanel = lazy(() => import("../components/DebugPanel"));
const ProblemsPanel = lazy(() => import("../components/ProblemsPanel"));
const ChatPanel = lazy(() => import("../components/ChatPanel"));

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
const isRunnable = (filePath: string) => {
  const extension = filePath.split(".").pop()?.toLowerCase();
  return ["js", "mjs", "cjs", "py", "go"].includes(extension ?? "") || (extension === "sh" && window.entropy && navigator.platform !== "Win32");
};
const DEFAULT_SETTINGS: EntropySettings = {
  theme: "dark", editorFontSize: 14, editorFontFamily: "Cascadia Code", tabSize: 2,
  wordWrap: false, minimap: false, autoSave: "off", autoSaveDelay: 1000, terminalFontSize: 13, aiChangeApproval: "ask", aiCommandApproval: "ask",
};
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
const lspLanguageFor = (filePath: string) => {
  const extension = filePath.split(".").pop()?.toLowerCase();
  if (["ts", "tsx"].includes(extension ?? "")) return "typescript";
  if (extension === "jsx") return "javascriptreact";
  if (["js", "mjs", "cjs"].includes(extension ?? "")) return "javascript";
  return null;
};
const workspaceFileUri = (rootPath: string, relativePath: string) => {
  const absolutePath = `${rootPath.replace(/\\/g, "/").replace(/\/$/, "")}/${relativePath.replace(/\\/g, "/")}`;
  const encoded = absolutePath.split("/").map((part) => encodeURIComponent(part).replace(/%3A/gi, ":")).join("/");
  return `file://${absolutePath.startsWith("/") ? "" : "/"}${encoded}`;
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
  const [workspace, setWorkspace] = useState<{ path: string; name: string; projectId: string } | null>(null);
  const [rootEntries, setRootEntries] = useState<Entry[]>([]);
  const [childrenByPath, setChildrenByPath] = useState<Record<string, Entry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [tabs, setTabs] = useState<FileTab[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const [sessionReady, setSessionReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [chatOpen, setChatOpen] = useState(true);
  const [terminalOpen, setTerminalOpen] = useState(false);
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [runMounted, setRunMounted] = useState(false);
  const [runOpen, setRunOpen] = useState(false);
  const [runRequest, setRunRequest] = useState<{ token: number; path: string } | null>(null);
  const [debugRequest, setDebugRequest] = useState<{ token: number; path: string } | null>(null);
  const [debugMounted, setDebugMounted] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [breakpoints, setBreakpoints] = useState<Record<string, number[]>>({});
  const breakpointDecorations = useRef<string[]>([]);
  const runRequestToken = useRef(0);
  const [activeSidebar, setActiveSidebar] = useState<"explorer" | "search" | "problems" | "git" | "settings" | "extensions" | "chat">("explorer");
  const [chatMounted, setChatMounted] = useState(false);
  const [gitBranch, setGitBranch] = useState<string | null>(null);
  const [settings, setSettings] = useState<EntropySettings>(DEFAULT_SETTINGS);
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1 });
  const [pendingReveal, setPendingReveal] = useState<{ path: string; line: number; column: number } | null>(null);
  const editorRef = useRef<MonacoEditor.IStandaloneCodeEditor | null>(null);
  const settingsRef = useRef(settings);
  const tabsRef = useRef(tabs);
  const saveTabRef = useRef<(tab: FileTab) => Promise<boolean>>(async () => false);
  const [entryDialog, setEntryDialog] = useState<EntryDialog | null>(null);
  const [entryName, setEntryName] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const updateGitBranch = useCallback((branch: string | null) => setGitBranch(branch), []);

  const toggleBreakpoint = useCallback((filePath: string, line: number) => {
    setBreakpoints((current) => {
      const existing = current[filePath] ?? [];
      const next = existing.includes(line) ? existing.filter((value) => value !== line) : [...existing, line].sort((a, b) => a - b);
      return { ...current, [filePath]: next };
    });
  }, []);

  useEffect(() => {
    if (!workspace) return;
    const timer = window.setTimeout(() => {
      const documents = tabs.flatMap((tab) => {
        const languageId = lspLanguageFor(tab.path);
        return languageId ? [{ path: tab.path, languageId, text: tab.content }] : [];
      });
      void window.entropy.syncLanguageServer(documents).catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : "TypeScript language server failed to start");
      });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [tabs, workspace]);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !activePath) return;
    breakpointDecorations.current = editor.deltaDecorations(breakpointDecorations.current, (breakpoints[activePath] ?? []).map((line) => ({
      range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
      options: { isWholeLine: false, glyphMarginClassName: "debug-breakpoint" },
    })));
  }, [activePath, breakpoints]);

  useEffect(() => window.entropy.onLanguageDocumentEdit(({ path, text }) => {
    setTabs((current) => current.map((tab) => tab.path === path ? { ...tab, content: text } : tab));
  }), []);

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
      const projectId = await window.entropy.getProjectId();
      setWorkspace({ ...selected, projectId });
      setGitBranch(null);
      setTabs([]);
      setActivePath(null);
      setSessionReady(true);
      setExpanded(new Set());
      setChildrenByPath({});
      await refreshDirectory(".");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not open workspace");
    }
  }, [refreshDirectory, tabs]);

  const openFile = useCallback(async (filePath: string) => {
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
  }, [tabs]);

  const revealDebugFrame = useCallback((frame: { line: number; column: number; source?: { path?: string } }) => {
    if (!workspace || !frame.source?.path) return;
    const root = workspace.path.replace(/\\/g, "/").replace(/\/$/, "");
    const sourcePath = frame.source.path.replace(/\\/g, "/");
    if (!sourcePath.toLowerCase().startsWith(`${root.toLowerCase()}/`)) return;
    const relativePath = sourcePath.slice(root.length + 1);
    setPendingReveal({ path: relativePath, line: frame.line, column: frame.column });
    if (activePath !== relativePath) void openFile(relativePath);
    else { editorRef.current?.revealLineInCenter(frame.line); editorRef.current?.setPosition({ lineNumber: frame.line, column: frame.column }); }
  }, [activePath, openFile, workspace]);

  const saveTab = useCallback(async (tab: FileTab) => {
    try {
      await window.entropy.writeFile(tab.path, tab.content);
      setTabs((current) => current.map((item) => item.path === tab.path ? { ...item, savedContent: tab.content } : item));
      setError(null);
      const parent = tab.path.includes("/") ? tab.path.slice(0, tab.path.lastIndexOf("/")) : ".";
      await refreshDirectory(parent === "." ? "." : parent);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save file");
      return false;
    }
  }, [refreshDirectory]);

  const acceptAIProposal = useCallback(async (proposal: WorkspaceChangeProposal) => {
    const openTab = tabsRef.current.find((tab) => tab.path === proposal.path);
    if (openTab && isDirty(openTab)) {
      const saveManual = window.confirm(`The editor has unsaved changes in ${proposal.path}. Click OK to save your manual version and mark this AI proposal stale. Click Cancel to keep the proposal pending; resolve or discard the editor changes before retrying.`);
      if (!saveManual) throw new Error("The proposal is still pending. Resolve or discard the unsaved editor changes before applying it.");
      if (!(await saveTab(openTab))) throw new Error("The manual editor changes could not be saved; the AI proposal remains pending.");
      const message = "Manual editor changes were saved. This proposal is stale; ask Entropy AI for a fresh proposal against the saved file.";
      await window.entropy.markWorkspaceProposalConflict(proposal.proposal_id, message);
      throw new Error(message);
    }
    const editor = activePath === proposal.path ? editorRef.current : null;
    editor?.updateOptions({ readOnly: true });
    try {
      return await window.entropy.acceptWorkspaceProposal(proposal.proposal_id);
    } finally {
      editor?.updateOptions({ readOnly: false });
    }
  }, [activePath, saveTab]);

  useEffect(() => window.entropy.onWorkspaceProposalApplied(({ path: changedPath, content, change_type }) => {
    const currentTab = tabsRef.current.find((tab) => tab.path === changedPath);
    if (currentTab && isDirty(currentTab)) {
      setError(`AI updated ${changedPath} on disk, but the editor has newer unsaved changes. Save or resolve the editor buffer before continuing.`);
      return;
    }
    setTabs((current) => current.map((tab) => tab.path === changedPath ? { ...tab, content, savedContent: content } : tab));
    if (activePath === changedPath && editorRef.current) {
      const editor = editorRef.current;
      const viewState = editor.saveViewState();
      const model = editor.getModel();
      if (model && model.getValue() !== content) model.setValue(content);
      if (viewState) window.requestAnimationFrame(() => editor.restoreViewState(viewState));
    }
    if (change_type === "created") {
      const parent = changedPath.includes("/") ? changedPath.slice(0, changedPath.lastIndexOf("/")) : ".";
      const directories = ["."];
      if (parent !== ".") {
        let current = "";
        for (const segment of parent.split("/")) { current = current ? `${current}/${segment}` : segment; directories.push(current); }
      }
      setExpanded((current) => new Set([...current, ...directories]));
      void Promise.all(directories.map((directory) => refreshDirectory(directory)));
    }
  }), [activePath, refreshDirectory]);

  const saveTabAs = useCallback(async (tab: FileTab) => {
    try {
      const destination = await window.entropy.chooseSaveAsPath(tab.path);
      if (!destination) return false;
      const existing = tabs.find((item) => item.path === destination && item.path !== tab.path);
      if (existing && isDirty(existing) && !window.confirm(`Replace the unsaved contents of ${destination}?`)) return false;
      await window.entropy.writeFile(destination, tab.content);
      setTabs((current) => [...current.filter((item) => item.path !== tab.path && item.path !== destination), { ...tab, path: destination, savedContent: tab.content }]);
      setActivePath(destination);
      setError(null);
      const parent = destination.includes("/") ? destination.slice(0, destination.lastIndexOf("/")) : ".";
      await refreshDirectory(parent);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save as a new file");
      return false;
    }
  }, [refreshDirectory, tabs]);

  const openEditorFind = useCallback((replace = false) => {
    const actionId = replace ? "editor.action.startFindReplaceAction" : "actions.find";
    void editorRef.current?.getAction(actionId)?.run();
  }, []);
  useEffect(() => {
    settingsRef.current = settings;
    tabsRef.current = tabs;
    saveTabRef.current = saveTab;
  }, [saveTab, settings, tabs]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          if (typeof window.entropy.getSettings !== "function" || typeof window.entropy.restoreWorkspace !== "function") {
            setError("Restart Entropy to load the latest editor features.");
            return;
          }
          setSettings(await window.entropy.getSettings());
          const saved = await window.entropy.restoreWorkspace();
          if (!saved) return;
          const projectId = await window.entropy.getProjectId();
          setWorkspace({ ...saved.workspace, projectId });
          setExpanded(new Set(["."]));
          await refreshDirectory(".");
          const restoredTabs = await Promise.all(saved.openFiles.map(async (filePath) => {
            try {
              const content = await window.entropy.readFile(filePath);
              return { path: filePath, content, savedContent: content };
            } catch { return null; }
          }));
          const validTabs = restoredTabs.filter((tab): tab is FileTab => tab !== null);
          setTabs(validTabs);
          setActivePath(validTabs.some((tab) => tab.path === saved.activePath) ? saved.activePath : validTabs[0]?.path ?? null);
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : "Could not restore the previous workspace");
        } finally {
          setSessionReady(true);
        }
      })();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [refreshDirectory]);

  const openFilesKey = tabs.map((tab) => tab.path).join("\0");
  useEffect(() => {
    if (!workspace || !sessionReady) return;
    const timer = window.setTimeout(() => {
      if (typeof window.entropy.saveEditorSession === "function") {
        void window.entropy.saveEditorSession(openFilesKey ? openFilesKey.split("\0") : [], activePath).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not save editor session"));
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activePath, openFilesKey, sessionReady, workspace]);

  const updateSettings = useCallback(async (partial: Partial<EntropySettings>) => {
    try {
      const next = await window.entropy.updateSettings(partial);
      setSettings(next);
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save settings");
    }
  }, []);

  useEffect(() => {
    if (settings.autoSave !== "afterDelay") return;
    const dirtyTabs = tabs.filter(isDirty);
    if (dirtyTabs.length === 0) return;
    const timer = window.setTimeout(() => dirtyTabs.forEach((tab) => void saveTab(tab)), settings.autoSaveDelay);
    return () => window.clearTimeout(timer);
  }, [saveTab, settings.autoSave, settings.autoSaveDelay, tabs]);

  useEffect(() => {
    if (settings.autoSave !== "onWindowChange") return;
    const onBlur = () => tabsRef.current.filter(isDirty).forEach((tab) => void saveTabRef.current(tab));
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [settings.autoSave]);

  const requestRun = useCallback(async (filePath: string) => {
    const tab = tabs.find((item) => item.path === filePath);
    if (tab && isDirty(tab) && !(await saveTab(tab))) return;
    setRunMounted(true);
    setRunOpen(true);
    setTerminalOpen(false);
    setRunRequest({ token: ++runRequestToken.current, path: filePath });
  }, [saveTab, tabs]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (activeTab) void saveTabAs(activeTab);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (activeTab) void saveTab(activeTab);
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "o") {
        event.preventDefault();
        void chooseWorkspace();
      }
      if (event.key === "F5" && activePath && isRunnable(activePath)) {
        event.preventDefault();
        void requestRun(activePath);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activePath, activeTab, chooseWorkspace, requestRun, saveTab, saveTabAs]);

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
    <div className="ide-shell" data-theme={settings.theme}>
      <header className="title-bar">
        <div className="brand"><span className="brand-mark"><Code2 /></span><strong>Entropy</strong><span className="title-separator">/</span><span className="project-name">{workspace?.name ?? "No workspace"}</span></div>
        <div className="title-actions"><span className="command-hint">Workspace editor</span>{activePath && isRunnable(activePath) && <button className="run-file-button" title="Run active file (F5)" onClick={() => void requestRun(activePath)}><Play /> Run</button>}<button title="Open workspace" onClick={() => void chooseWorkspace()}>Open Folder</button><button className={chatOpen ? "run-file-button" : ""} title="Toggle Entropy AI" aria-label="Toggle Entropy AI" onClick={() => { setChatMounted(true); setChatOpen((open) => !open); }}><Bot /> Entropy AI</button></div>
      </header>
      <div className="workbench">
        <aside className="activity-bar" aria-label="Activity bar">
          <button className={activeSidebar === "explorer" ? "activity-active" : ""} title="Explorer" onClick={() => { if (activeSidebar === "explorer") setSidebarOpen((open) => !open); else { setActiveSidebar("explorer"); setSidebarOpen(true); } }}><PanelLeftClose /></button>
          <button className={activeSidebar === "search" ? "activity-active" : ""} title="Search" onClick={() => { if (activeSidebar === "search") setSidebarOpen((open) => !open); else { setActiveSidebar("search"); setSidebarOpen(true); } }}><SearchIcon /></button>
          <button className={activeSidebar === "problems" ? "activity-active" : ""} title="Problems" onClick={() => { if (activeSidebar === "problems") setSidebarOpen((open) => !open); else { setActiveSidebar("problems"); setSidebarOpen(true); } }}><CircleAlert /></button>
          <button className={activeSidebar === "git" ? "activity-active" : ""} title="Source Control" onClick={() => { if (activeSidebar === "git") setSidebarOpen((open) => !open); else { setActiveSidebar("git"); setSidebarOpen(true); } }}><GitBranch /></button>
          <div className="activity-spacer" />
          <button className={activeSidebar === "extensions" ? "activity-active" : ""} title="Extensions" onClick={() => { if (activeSidebar === "extensions") setSidebarOpen((open) => !open); else { setActiveSidebar("extensions"); setSidebarOpen(true); } }}><Blocks /></button>
          <button className={activeSidebar === "settings" ? "activity-active" : ""} title="Settings" onClick={() => { if (activeSidebar === "settings") setSidebarOpen((open) => !open); else { setActiveSidebar("settings"); setSidebarOpen(true); } }}><SettingsIcon /></button>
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
        {sidebarOpen && activeSidebar === "problems" && <Suspense fallback={<aside className="problems-pane"><div className="pane-heading">PROBLEMS</div></aside>}><ProblemsPanel enabled={Boolean(workspace)} onNavigate={(path, line, column) => void openSearchResult(path, line, column)} /></Suspense>}
        {sidebarOpen && activeSidebar === "git" && <Suspense fallback={<aside className="explorer-pane"><div className="pane-heading">SOURCE CONTROL</div></aside>}><GitPanel key={workspace?.path ?? "no-workspace"} enabled={Boolean(workspace)} onBranchUpdate={updateGitBranch} /></Suspense>}
        {sidebarOpen && activeSidebar === "settings" && <Suspense fallback={<aside className="explorer-pane"><div className="pane-heading">SETTINGS</div></aside>}><SettingsPanel settings={settings} onUpdate={(partial) => void updateSettings(partial)} /></Suspense>}
        {sidebarOpen && activeSidebar === "extensions" && <Suspense fallback={<aside className="explorer-pane"><div className="pane-heading">EXTENSIONS</div></aside>}><ExtensionsPanel /></Suspense>}
        <main className="editor-area">
          <div className="editor-tabs">
            {tabs.map((tab) => <button key={tab.path} className={`editor-tab ${activePath === tab.path ? "active" : ""}`} onClick={() => setActivePath(tab.path)} title={tab.path}>
              <File /><span>{tab.path.split("/").pop()}</span>{isDirty(tab) && <i className="dirty-dot" />}
              <span className="tab-close" role="button" aria-label={`Close ${tab.path}`} onClick={(event) => { event.stopPropagation(); if (isDirty(tab) && !window.confirm(`Discard unsaved changes to ${tab.path}?`)) return; setTabs((items) => items.filter((item) => item.path !== tab.path)); if (activePath === tab.path) setActivePath(tabs.find((item) => item.path !== tab.path)?.path ?? null); }}><X /></span>
            </button>)}
            {activeTab && <div className="editor-file-actions">
              <button className="editor-tool" title="Find in file (Ctrl+F)" onClick={() => openEditorFind()}><SearchIcon /></button>
              <button className="editor-tool" title="Replace in file (Ctrl+H)" onClick={() => openEditorFind(true)}><ReplaceIcon /></button>
              <button className="editor-tool" title="Save As (Ctrl+Shift+S)" onClick={() => void saveTabAs(activeTab)}><FilePlus2 /></button>
              {["js", "mjs", "cjs", "py"].includes(activeTab.path.split(".").pop()?.toLowerCase() ?? "") && <button className="editor-tool" title="Start debugging" onClick={() => { if (!workspace) return; setDebugRequest({ token: Date.now(), path: activeTab.path }); setDebugMounted(true); setDebugOpen(true); setRunOpen(false); setTerminalOpen(false); }}><Bug /></button>}
              <button className="save-button" title="Save (Ctrl+S)" onClick={() => void saveTab(activeTab)} disabled={!isDirty(activeTab)}><Save /></button>
            </div>}
          </div>
          {activeTab ? <div className="monaco-host"><Suspense fallback={<div className="load-placeholder">Loading editor…</div>}><Editor key={activeTab.path} height="100%" path={workspace ? workspaceFileUri(workspace.path, activeTab.path) : activeTab.path} language={languageFor(activeTab.path)} theme={settings.theme === "dark" ? "vs-dark" : "vs"} value={activeTab.content} onMount={(editor, monaco) => { editorRef.current = editor; if (workspace) registerMonacoLsp(monaco, workspace.path, (message) => setError(message)); editor.onMouseDown((event) => { if (event.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN && event.target.position) toggleBreakpoint(activeTab.path, event.target.position.lineNumber); }); const position = editor.getPosition(); if (position) setCursor({ line: position.lineNumber, column: position.column }); if (pendingReveal?.path === activeTab.path) { const target = { lineNumber: pendingReveal.line, column: pendingReveal.column }; editor.revealPositionInCenter(target); editor.setPosition(target); setPendingReveal(null); } editor.onDidChangeCursorPosition(({ position: next }) => setCursor({ line: next.lineNumber, column: next.column })); editor.onDidBlurEditorWidget(() => { if (settingsRef.current.autoSave === "onFocusChange") { const current = tabsRef.current.find((tab) => tab.path === activeTab.path); if (current && isDirty(current)) void saveTabRef.current(current); } }); }} onChange={(value) => setTabs((items) => items.map((tab) => tab.path === activePath ? { ...tab, content: value ?? "" } : tab))} options={{ glyphMargin: true, minimap: { enabled: settings.minimap }, fontSize: settings.editorFontSize, fontFamily: settings.editorFontFamily, automaticLayout: true, scrollBeyondLastLine: false, tabSize: settings.tabSize, wordWrap: settings.wordWrap ? "on" : "off", renderLineHighlight: "all", padding: { top: 12 } }} /></Suspense></div>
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
          {terminalMounted && <Suspense fallback={terminalOpen ? <div className="terminal-loading">Loading terminal…</div> : null}><TerminalPanel open={terminalOpen} enabled={Boolean(workspace)} fontSize={settings.terminalFontSize} onClose={() => setTerminalOpen(false)} /></Suspense>}
          {runMounted && <Suspense fallback={runOpen ? <div className="terminal-loading">Loading run output…</div> : null}><RunPanel open={runOpen} request={runRequest} onClose={() => setRunOpen(false)} /></Suspense>}
          {debugMounted && <Suspense fallback={debugOpen ? <div className="terminal-loading">Loading debugger…</div> : null}><DebugPanel open={debugOpen} request={debugRequest} breakpoints={debugRequest ? breakpoints[debugRequest.path] ?? [] : []} workspaceRoot={workspace?.path ?? ""} onFrame={revealDebugFrame} onClose={() => setDebugOpen(false)} /></Suspense>}
        </main>
        {chatMounted && sessionReady && <div className="chat-panel-host" style={{ display: chatOpen ? "flex" : "none" }}><Suspense fallback={<aside className="chat-pane"><div className="pane-heading">ENTROPY AI</div></aside>}><ChatPanel key={workspace?.projectId ?? "global"} workspacePath={workspace?.path ?? null} projectId={workspace?.projectId ?? null} approvalMode={settings.aiChangeApproval} commandApprovalMode={settings.aiCommandApproval} onAcceptProposal={acceptAIProposal} /></Suspense></div>}
      </div>
      <footer className="status-bar"><span><span className="status-dot" />{workspace?.name ?? "No workspace"}</span>{gitBranch && <span className="status-branch"><GitBranch /> {gitBranch}</span>}<span className="status-spacer" />{activeTab && <><span>{languageFor(activeTab.path)}</span><span>UTF-8</span><span>LF</span><span>Spaces: 2</span><span>Ln {cursor.line}, Col {cursor.column}</span></>}<button className={terminalOpen ? "terminal-status active" : "terminal-status"} onClick={() => { setTerminalOpen((open) => !open); setRunOpen(false); setDebugOpen(false); setTerminalMounted(true); }}><TerminalIcon /> Terminal</button>{runMounted && <button className={runOpen ? "terminal-status active" : "terminal-status"} onClick={() => { setRunOpen((open) => !open); setTerminalOpen(false); setDebugOpen(false); }}><Play /> Run</button>}{debugMounted && <button className={debugOpen ? "terminal-status active" : "terminal-status"} onClick={() => { setDebugOpen((open) => !open); setTerminalOpen(false); setRunOpen(false); }}><Bug /> Debug</button>}</footer>
    </div>
  );
}
