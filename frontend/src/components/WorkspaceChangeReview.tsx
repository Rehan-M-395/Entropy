import { useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { WorkspaceChangeProposal } from "../types/electron";

type DiffRow = { kind: "same" | "add" | "remove"; oldLine?: number; newLine?: number; text: string };

function diffRows(before: string, after: string): DiffRow[] {
  const oldLines = before ? before.split("\n") : [];
  const newLines = after ? after.split("\n") : [];
  if (oldLines.length * newLines.length > 360_000) {
    return [
      ...oldLines.map((text, index) => ({ kind: "remove" as const, oldLine: index + 1, text })),
      ...newLines.map((text, index) => ({ kind: "add" as const, newLine: index + 1, text })),
    ];
  }
  const table = Array.from({ length: oldLines.length + 1 }, () => new Uint32Array(newLines.length + 1));
  for (let oldIndex = oldLines.length - 1; oldIndex >= 0; oldIndex -= 1) {
    for (let newIndex = newLines.length - 1; newIndex >= 0; newIndex -= 1) {
      table[oldIndex][newIndex] = oldLines[oldIndex] === newLines[newIndex]
        ? table[oldIndex + 1][newIndex + 1] + 1
        : Math.max(table[oldIndex + 1][newIndex], table[oldIndex][newIndex + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let oldIndex = 0;
  let newIndex = 0;
  while (oldIndex < oldLines.length || newIndex < newLines.length) {
    if (oldIndex < oldLines.length && newIndex < newLines.length && oldLines[oldIndex] === newLines[newIndex]) {
      rows.push({ kind: "same", oldLine: oldIndex + 1, newLine: newIndex + 1, text: oldLines[oldIndex] });
      oldIndex += 1;
      newIndex += 1;
    } else if (oldIndex < oldLines.length && (newIndex === newLines.length || table[oldIndex + 1][newIndex] >= table[oldIndex][newIndex + 1])) {
      rows.push({ kind: "remove", oldLine: oldIndex + 1, text: oldLines[oldIndex++] });
    } else {
      rows.push({ kind: "add", newLine: newIndex + 1, text: newLines[newIndex++] });
    }
  }
  return rows;
}

export default function WorkspaceChangeReview({
  proposals,
  busyIds,
  locked,
  onAccept,
  onReject,
  onAcceptAll,
}: {
  proposals: WorkspaceChangeProposal[];
  busyIds: Set<string>;
  locked: boolean;
  onAccept(proposal: WorkspaceChangeProposal): void;
  onReject(proposal: WorkspaceChangeProposal): void;
  onAcceptAll(): void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const pending = proposals.filter((proposal) => proposal.status === "pending");
  const completed = proposals.filter((proposal) => proposal.status !== "pending");
  if (!proposals.length) return null;
  const toggle = (id: string) => setCollapsed((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return <section id="entropy-ai-change-review" className="workspace-review" aria-label="AI file change review" tabIndex={-1}>
    <header><strong>AI changes</strong><span>{pending.length ? `${pending.length} pending review` : "No pending changes"}</span>{pending.length > 1 && <button onClick={onAcceptAll} disabled={busyIds.size > 0 || locked}>Accept all</button>}</header>
    {pending.map((proposal) => {
      const isExpanded = !collapsed.has(proposal.proposal_id);
      const rows = diffRows(proposal.old_content, proposal.proposed_content);
      const busy = busyIds.has(proposal.proposal_id);
      return <article className={`workspace-review-card status-${proposal.status}`} key={proposal.proposal_id}>
        <div className="workspace-review-title"><button className="workspace-review-toggle" onClick={() => toggle(proposal.proposal_id)} aria-expanded={isExpanded}>{isExpanded ? <ChevronDown /> : <ChevronRight />}</button><div><strong>{proposal.path.split(/[\\/]/).pop()}</strong><small>{proposal.path} · {proposal.change_type === "created" ? "Created" : "Modified"}</small></div><span className="workspace-review-status">{busy ? "Applying…" : proposal.status}</span></div>
        {isExpanded && <div className="workspace-diff" role="table" aria-label={`Changes to ${proposal.path}`}>{rows.map((row, index) => <div className={`workspace-diff-row ${row.kind}`} role="row" key={`${row.kind}-${row.oldLine ?? ""}-${row.newLine ?? ""}-${index}`}><span className="workspace-diff-old-number">{row.oldLine ?? ""}</span><span className="workspace-diff-new-number">{row.newLine ?? ""}</span><code>{row.kind === "add" ? "+ " : row.kind === "remove" ? "− " : "  "}{row.text || " "}</code></div>)}</div>}
        {proposal.status === "conflict" && <p className="workspace-review-message">The file changed or has unsaved editor changes. Resolve them and request a fresh proposal.</p>}
        {proposal.status === "failed" && proposal.error && <p className="workspace-review-message">{proposal.error}</p>}
        {proposal.status === "pending" && <div className="workspace-review-actions"><button onClick={() => onAccept(proposal)} disabled={busy || locked}>Accept</button><button onClick={() => onReject(proposal)} disabled={busy || locked}>Reject</button><button className="workspace-review-inspect" onClick={() => toggle(proposal.proposal_id)}>{isExpanded ? "Hide diff" : "Review diff"}</button></div>}
      </article>;
    })}
    {completed.length > 0 && <div className="workspace-review-history"><button onClick={() => setCompletedExpanded((open) => !open)} aria-expanded={completedExpanded}>{completedExpanded ? "Hide" : "Show"} completed changes ({completed.length})</button>{completedExpanded && completed.map((proposal) => <div className="workspace-review-completed" key={proposal.proposal_id}><strong>{proposal.path}</strong><span>{proposal.change_type === "created" ? "Created" : "Modified"} · {proposal.status}</span></div>)}</div>}
  </section>;
}
