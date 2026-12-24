import { useState } from "react";
import { Check, ChevronDown, ChevronUp, CircleStop, Play, X } from "lucide-react";
import type { AICommandProposal } from "../types/electron";

export default function CommandReviewPanel({ proposals, busyIds, locked = false, onAccept, onReject, onStop, onInput }: {
  proposals: AICommandProposal[];
  busyIds: Set<string>;
  locked?: boolean;
  onAccept(proposal: AICommandProposal): void;
  onReject(proposal: AICommandProposal): void;
  onStop(proposal: AICommandProposal): void;
  onInput(proposal: AICommandProposal, value: string): void;
}) {
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [collapsed, setCollapsed] = useState(false);
  const pending = proposals.filter((item) => item.status === "pending");
  const active = proposals.filter((item) => item.status === "running");
  if (!proposals.length) return null;
  const summary = pending.length ? `${pending.length} awaiting approval` : active.length ? `${active.length} running` : "Recent commands";
  return <section className={`ai-command-review ${collapsed ? "collapsed" : ""}`} aria-label="AI command review" tabIndex={-1}>
    <header><strong>AI commands</strong><span>{summary}</span><button type="button" className="ai-command-collapse" aria-expanded={!collapsed} aria-label={collapsed ? "Show AI command panel" : "Hide AI command panel"} title={collapsed ? "Show AI command panel" : "Hide AI command panel"} onClick={() => setCollapsed((value) => !value)}>{collapsed ? <ChevronUp /> : <ChevronDown />}</button></header>
    {!collapsed && <>
    <small className="ai-command-security-note">Review commands before approval. Shell programs may access paths beyond their working directory.</small>
    <div className="ai-command-list" id="ai-command-list">
      {proposals.slice(-5).reverse().map((proposal) => <article key={proposal.proposal_id} className="ai-command-card">
        <div className="ai-command-top"><code>{proposal.command || "Command proposal"}</code><span>{proposal.status}{proposal.exit_code !== undefined && proposal.exit_code !== null ? ` · exit ${proposal.exit_code}` : ""}</span></div>
        {proposal.process_id && <small>Process: {proposal.process_id}</small>}
        <small>Working directory: {proposal.working_directory}</small>
        {proposal.error && <p className="ai-command-error">{proposal.error}</p>}
        {(proposal.stdout || proposal.stderr) && <pre className="ai-command-output">{proposal.stdout}{proposal.stderr ? `\n${proposal.stderr}` : ""}</pre>}
        {proposal.status === "pending" && <div className="ai-command-actions"><button disabled={locked || busyIds.has(proposal.proposal_id)} onClick={() => onAccept(proposal)}><Check /> Accept and run</button><button disabled={locked || busyIds.has(proposal.proposal_id)} onClick={() => onReject(proposal)}><X /> Reject</button></div>}
        {proposal.status === "running" && <div className="ai-command-actions"><input aria-label="Send interactive terminal input" value={inputs[proposal.proposal_id] || ""} onChange={(event) => setInputs((current) => ({ ...current, [proposal.proposal_id]: event.target.value }))} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); onInput(proposal, inputs[proposal.proposal_id] || ""); setInputs((current) => ({ ...current, [proposal.proposal_id]: "" })); } }} placeholder="Input for command…" /><button onClick={() => onInput(proposal, inputs[proposal.proposal_id] || "")}><Play /> Send</button><button onClick={() => onStop(proposal)}><CircleStop /> Stop</button></div>}
      </article>)}
    </div>
    </>}
  </section>;
}
