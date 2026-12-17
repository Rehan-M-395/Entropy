export {};

export type EntropySettings = {
  theme: "dark" | "light";
  editorFontSize: number;
  editorFontFamily: "Cascadia Code" | "Consolas" | "Fira Code" | "JetBrains Mono" | "Monaco";
  tabSize: 2 | 4 | 8;
  wordWrap: boolean;
  minimap: boolean;
  autoSave: "off" | "afterDelay" | "onFocusChange" | "onWindowChange";
  autoSaveDelay: 500 | 1000 | 2000 | 5000;
  terminalFontSize: number;
};

export type EntropyExtension = { id: string; name: string; version: string; description: string; publisher: string; installed: true };
export type LspDiagnostic = { range: { start: { line: number; character: number }; end: { line: number; character: number } }; severity?: number; message: string; source?: string; code?: string | number };

declare global {
  interface Window {
    entropy: {
      openWorkspace(): Promise<{ path: string; name: string } | null>;
      restoreWorkspace(): Promise<{
        workspace: { path: string; name: string };
        openFiles: string[];
        activePath: string | null;
      } | null>;
      syncLanguageServer(documents: Array<{ path: string; languageId: string; text: string }>): Promise<void>;
      languageServerRequest(relativePath: string, method: string, params: Record<string, unknown>): Promise<unknown>;
      onLanguageDiagnostics(callback: (payload: { path: string; diagnostics: LspDiagnostic[] }) => void): () => void;
      onLanguageServerError(callback: (message: string) => void): () => void;
      onLanguageDocumentEdit(callback: (payload: { path: string; text: string }) => void): () => void;
      startDebug(relativePath: string): Promise<{ id: string; filePath: string }>;
      debugRequest(id: string, command: string, args?: Record<string, unknown>): Promise<{ body?: Record<string, unknown>; success: boolean }>;
      onDebugEvent(callback: (payload: { id: string; message: Record<string, unknown> }) => void): () => void;
      onDebugOutput(callback: (payload: { id: string; text: string }) => void): () => void;
      onDebugEnded(callback: (payload: { id: string }) => void): () => void;
      saveEditorSession(openFiles: string[], activePath: string | null): Promise<void>;
      chooseSaveAsPath(suggestedPath: string): Promise<string | null>;
      listDirectory(relativePath?: string): Promise<Array<{ name: string; kind: "file" | "directory" | "blocked" }>>;
      readFile(relativePath: string): Promise<string>;
      executeWorkspaceTool(name: string, args: Record<string, unknown>): Promise<unknown>;
      logToolEvent(event: Record<string, unknown>): void;
      writeFile(relativePath: string, content: string): Promise<void>;
      createEntry(relativePath: string, kind: "file" | "directory"): Promise<void>;
      renameEntry(relativePath: string, newName: string): Promise<void>;
      deleteEntry(relativePath: string): Promise<void>;
      searchWorkspace(query: string, caseSensitive: boolean): Promise<{
        matches: Array<{ path: string; line: number; column: number; text: string }>;
        filesSearched: number;
        truncated: boolean;
      }>;
      replaceWorkspace(query: string, replacement: string, caseSensitive: boolean): Promise<{
        replacementCount: number;
        filesChanged: number;
        changedPaths: string[];
        truncated: boolean;
      }>;
      gitStatus(): Promise<{
        isRepository: boolean;
        branch: string | null;
        branches: string[];
        staged: Array<{ path: string; status: string }>;
        unstaged: Array<{ path: string; status: string }>;
      }>;
      gitInit(): Promise<Awaited<ReturnType<Window["entropy"]["gitStatus"]>>>;
      gitStage(relativePath: string, stage: boolean): Promise<Awaited<ReturnType<Window["entropy"]["gitStatus"]>>>;
      gitCommit(message: string): Promise<Awaited<ReturnType<Window["entropy"]["gitStatus"]>>>;
      gitDiff(relativePath: string, staged: boolean): Promise<string>;
      gitHistory(): Promise<Array<{ hash: string; shortHash: string; author: string; date: string; subject: string }>>;
      gitSwitchBranch(branch: string): Promise<Awaited<ReturnType<Window["entropy"]["gitStatus"]>>>;
      gitRemote(operation: "pull" | "push"): Promise<Awaited<ReturnType<Window["entropy"]["gitStatus"]>>>;
      startRun(relativePath: string): Promise<{ id: string; filePath: string }>;
      writeRunInput(id: string, data: string): Promise<void>;
      stopRun(id: string): Promise<void>;
      onRunEvent(callback: (event: {
        id: string;
        type: "data" | "error" | "exit";
        stream: "stdout" | "stderr" | "system";
        value: string | number | { code: number | null; signal: string | null } | null;
      }) => void): () => void;
      getSettings(): Promise<EntropySettings>;
      updateSettings(partial: Partial<EntropySettings>): Promise<EntropySettings>;
      listExtensions(): Promise<EntropyExtension[]>;
      installExtension(): Promise<Omit<EntropyExtension, "installed"> | null>;
      uninstallExtension(id: string): Promise<void>;
      startTerminal(columns: number, rows: number): Promise<{ id: string; platform: string }>;
      writeTerminal(id: string, data: string): Promise<void>;
      closeTerminal(id: string): Promise<void>;
      onTerminalEvent(callback: (event: { id: string; type: "data" | "error" | "exit"; value: string | number | null }) => void): () => void;
    };
  }
}
