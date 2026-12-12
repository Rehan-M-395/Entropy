import { useSyncExternalStore } from "react";
import { CircleAlert, TriangleAlert } from "lucide-react";
import { getDiagnosticsSnapshot, subscribeDiagnostics } from "../lsp/diagnosticsStore";

export default function ProblemsPanel({ enabled, onNavigate }: { enabled: boolean; onNavigate(path: string, line: number, column: number): void }) {
  const files = useSyncExternalStore(subscribeDiagnostics, getDiagnosticsSnapshot, getDiagnosticsSnapshot);
  const count = files.reduce((total, file) => total + file.diagnostics.length, 0);
  return <aside className="problems-pane" aria-label="Problems">
    <div className="pane-heading"><span>PROBLEMS</span><span className="problems-count">{count}</span></div>
    {!enabled ? <div className="problems-empty">Open a workspace to view diagnostics.</div> : count === 0 ? <div className="problems-empty">No problems detected.</div> : <div className="problems-files">
      {files.map(({ path, diagnostics }) => <section className="problems-file" key={path}>
        <div className="problems-file-heading" title={path}><span>{path}</span><span>{diagnostics.length}</span></div>
        {diagnostics.map((diagnostic, index) => {
          const line = diagnostic.range.start.line + 1;
          const column = diagnostic.range.start.character + 1;
          const severity = diagnostic.severity === 1 ? "error" : diagnostic.severity === 2 ? "warning" : "info";
          return <button className={`problem-item problem-${severity}`} key={`${line}:${column}:${index}`} onClick={() => onNavigate(path, line, column)} title={diagnostic.message}>
            {severity === "error" ? <CircleAlert /> : <TriangleAlert />}
            <span className="problem-text"><span>{diagnostic.message}</span><small>{line}:{column}{diagnostic.source ? ` · ${diagnostic.source}` : ""}{diagnostic.code ? ` · ${diagnostic.code}` : ""}</small></span>
          </button>;
        })}
      </section>)}
    </div>}
  </aside>;
}
