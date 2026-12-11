import { useMemo, useState, type FormEvent } from "react";
import { CaseSensitive, ChevronDown, ChevronRight, FileText, Replace, Search, X } from "lucide-react";

type SearchMatch = { path: string; line: number; column: number; text: string };
type SearchResult = { matches: SearchMatch[]; filesSearched: number; truncated: boolean };

export default function SearchPanel({ enabled, hasUnsavedFiles, onOpenResult, onWorkspaceChanged }: {
  enabled: boolean;
  hasUnsavedFiles: boolean;
  onOpenResult(path: string, line: number, column: number): void;
  onWorkspaceChanged(paths: string[]): Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const groups = useMemo(() => {
    const grouped = new Map<string, SearchMatch[]>();
    for (const match of result?.matches ?? []) grouped.set(match.path, [...(grouped.get(match.path) ?? []), match]);
    return [...grouped.entries()];
  }, [result]);

  const runSearch = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!enabled || !query.trim()) return;
    setLoading(true);
    setError(null);
    setMessage(null);
    setConfirmReplace(false);
    try {
      if (typeof window.entropy.searchWorkspace !== "function") {
        throw new Error("Restart Entropy to load the updated search feature.");
      }
      const next = await window.entropy.searchWorkspace(query, caseSensitive);
      setResult(next);
      setCollapsed(new Set());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Search failed");
    } finally {
      setLoading(false);
    }
  };

  const runReplace = async () => {
    setLoading(true);
    setError(null);
    setMessage(null);
    try {
      if (typeof window.entropy.replaceWorkspace !== "function") {
        throw new Error("Restart Entropy to load the updated search feature.");
      }
      const summary = await window.entropy.replaceWorkspace(query, replacement, caseSensitive);
      setMessage(`Replaced ${summary.replacementCount} occurrence${summary.replacementCount === 1 ? "" : "s"} in ${summary.filesChanged} file${summary.filesChanged === 1 ? "" : "s"}.`);
      setConfirmReplace(false);
      await onWorkspaceChanged(summary.changedPaths);
      const next = await window.entropy.searchWorkspace(query, caseSensitive);
      setResult(next);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Replace failed");
    } finally {
      setLoading(false);
    }
  };

  return <aside className="search-pane">
    <div className="pane-heading"><span>SEARCH</span></div>
    {!enabled ? <div className="search-empty">Open a folder to search its files.</div> : <>
      <form className="search-form" onSubmit={(event) => void runSearch(event)}>
        <div className="search-field"><Search /><input value={query} onChange={(event) => { setQuery(event.target.value); setResult(null); }} placeholder="Search" aria-label="Search in workspace" /><button type="button" title={caseSensitive ? "Case sensitive: on" : "Match case"} className={caseSensitive ? "option-active" : ""} onClick={() => { setCaseSensitive((value) => !value); setResult(null); }}><CaseSensitive /></button></div>
        {replaceOpen && <div className="search-field"><Replace /><input value={replacement} onChange={(event) => setReplacement(event.target.value)} placeholder="Replace" aria-label="Replace with" /><button type="button" title="Close replace" onClick={() => setReplaceOpen(false)}><X /></button></div>}
        <div className="search-actions"><button type="button" onClick={() => setReplaceOpen((open) => !open)}>{replaceOpen ? "Hide replace" : "Replace"}</button><button className="search-submit" type="submit" disabled={!query.trim() || loading}>{loading ? "Searching…" : "Search"}</button></div>
      </form>
      {replaceOpen && hasUnsavedFiles && <div className="search-notice">Save or close unsaved editor tabs before replacing files.</div>}
      {replaceOpen && result?.matches.length ? <div className="replace-actions">{confirmReplace ? <><span>Replace all {result.matches.length}{result.truncated ? "+" : ""} matches?</span><button onClick={() => void runReplace()} disabled={loading || hasUnsavedFiles}>Confirm</button><button onClick={() => setConfirmReplace(false)}>Cancel</button></> : <button onClick={() => setConfirmReplace(true)} disabled={loading || hasUnsavedFiles}>Replace All</button>}</div> : null}
      {message && <div className="search-message">{message}</div>}
      {error && <div className="search-error" role="alert">{error}</div>}
      {result && <div className="search-summary">{result.matches.length}{result.truncated ? "+" : ""} result{result.matches.length === 1 ? "" : "s"} in {result.filesSearched} files</div>}
      {result?.truncated && <div className="search-notice">Results were capped. Narrow the search to see more matches.</div>}
      {result && result.matches.length === 0 && !loading && <div className="search-empty">No matches found.</div>}
      <div className="search-results">{groups.map(([filePath, matches]) => {
        const isCollapsed = collapsed.has(filePath);
        return <section className="search-file-group" key={filePath}>
          <button className="search-file-heading" title={filePath} onClick={() => setCollapsed((current) => { const next = new Set(current); if (next.has(filePath)) next.delete(filePath); else next.add(filePath); return next; })}>
            {isCollapsed ? <ChevronRight /> : <ChevronDown />}<FileText /><span>{filePath}</span><small>{matches.length}</small>
          </button>
          {!isCollapsed && matches.map((match, index) => <button className="search-result-row" key={`${match.line}-${match.column}-${index}`} onClick={() => onOpenResult(match.path, match.line, match.column)} title={`${match.path}:${match.line}`}>
            <span className="search-line-number">{match.line}</span><span className="search-snippet">{match.text || "(empty line)"}</span>
          </button>)}
        </section>;
      })}</div>
    </>}
  </aside>;
}
