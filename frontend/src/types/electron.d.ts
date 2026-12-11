export {};

declare global {
  interface Window {
    entropy: {
      openWorkspace(): Promise<{ path: string; name: string } | null>;
      listDirectory(relativePath?: string): Promise<Array<{ name: string; kind: "file" | "directory" | "blocked" }>>;
      readFile(relativePath: string): Promise<string>;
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
      startTerminal(columns: number, rows: number): Promise<{ id: string; platform: string }>;
      writeTerminal(id: string, data: string): Promise<void>;
      closeTerminal(id: string): Promise<void>;
      onTerminalEvent(callback: (event: { id: string; type: "data" | "error" | "exit"; value: string | number | null }) => void): () => void;
    };
  }
}
