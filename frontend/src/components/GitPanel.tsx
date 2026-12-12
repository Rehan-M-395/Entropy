import { useCallback, useEffect, useState } from "react";
import {
  ArrowDownToLine, ArrowUpFromLine, Check, ChevronDown, ChevronRight,
  CircleDot, FileCode2, GitBranch, History, Minus, Plus, RefreshCw,
} from "lucide-react";

type Change = { path: string; status: string };
type GitStatus = {
  isRepository: boolean;
  branch: string | null;
  branches: string[];
  staged: Change[];
  unstaged: Change[];
};
type Commit = { hash: string; shortHash: string; author: string; date: string; subject: string };

export default function GitPanel({ enabled, onBranchUpdate }: { enabled: boolean; onBranchUpdate(branch: string | null): void }) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [commitMessage, setCommitMessage] = useState("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<Commit[] | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [selectedDiff, setSelectedDiff] = useState<{ path: string; staged: boolean; text: string } | null>(null);
  const [stagedOpen, setStagedOpen] = useState(true);
  const [changesOpen, setChangesOpen] = useState(true);

  const refresh = useCallback(async () => {
    setLoading("status");
    setError(null);
    try {
      const next = await window.entropy.gitStatus();
      setStatus(next);
      onBranchUpdate(next.branch);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not read Git status");
    } finally {
      setLoading(null);
    }
  }, [onBranchUpdate]);

  useEffect(() => {
    if (!enabled) return;
    const timer = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(timer);
  }, [enabled, refresh]);

  const runStatusAction = async (label: string, action: () => Promise<GitStatus>, success?: string) => {
    setLoading(label);
    setError(null);
    setNotice(null);
    try {
      const next = await action();
      setStatus(next);
      onBranchUpdate(next.branch);
      if (success) setNotice(success);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `Git ${label} failed`);
      return false;
    } finally {
      setLoading(null);
    }
  };

  const stageFile = (change: Change, stage: boolean) => runStatusAction(stage ? "stage" : "unstage", () => window.entropy.gitStage(change.path, stage));

  const showDiff = async (change: Change, staged: boolean) => {
    setSelectedDiff({ path: change.path, staged, text: "Loading diff…" });
    setError(null);
    try {
      const text = change.status === "??" && !staged
        ? "Untracked file. Stage it to include it in the staged diff."
        : await window.entropy.gitDiff(change.path, staged);
      setSelectedDiff({ path: change.path, staged, text: text || "No diff to display." });
    } catch (reason) {
      setSelectedDiff(null);
      setError(reason instanceof Error ? reason.message : "Could not load diff");
    }
  };

  const toggleHistory = async () => {
    const opening = !historyOpen;
    setHistoryOpen(opening);
    if (!opening || history) return;
    setHistoryError(null);
    try { setHistory(await window.entropy.gitHistory()); }
    catch (reason) { setHistoryError(reason instanceof Error ? reason.message : "Could not load Git history"); }
  };

  if (!enabled) return <aside className="git-pane"><div className="pane-heading"><span>SOURCE CONTROL</span></div><p className="git-empty">Open a folder to see source control.</p></aside>;

  return <aside className="git-pane">
    <div className="pane-heading"><span>SOURCE CONTROL</span><div><button title="Refresh Git status" disabled={loading !== null} onClick={() => void refresh()}><RefreshCw /></button></div></div>
    {status?.isRepository ? <>
      <div className="git-toolbar">
        <button title="Pull (fast-forward only)" disabled={loading !== null} onClick={() => void runStatusAction("pull", () => window.entropy.gitRemote("pull"), "Pulled changes.")}><ArrowDownToLine /> Pull</button>
        <button title="Push" disabled={loading !== null} onClick={() => void runStatusAction("push", () => window.entropy.gitRemote("push"), "Pushed changes.")}><ArrowUpFromLine /> Push</button>
        <button title="View history" onClick={() => void toggleHistory()}><History /> History</button>
      </div>
      <label className="git-branch-select"><GitBranch /><span>Branch</span><select aria-label="Current branch" value={status.branch ?? ""} disabled={loading !== null || status.branches.length === 0} onChange={(event) => void runStatusAction("switch branch", () => window.entropy.gitSwitchBranch(event.target.value))}>
        {!status.branch && <option value="">No branch</option>}{status.branch && !status.branches.includes(status.branch) && <option value={status.branch}>{status.branch}</option>}{status.branches.map((branch) => <option key={branch} value={branch}>{branch}</option>)}
      </select></label>
      <div className="git-commit-box"><textarea value={commitMessage} onChange={(event) => setCommitMessage(event.target.value)} placeholder="Commit message" aria-label="Commit message" maxLength={5000} /><button disabled={loading !== null || !commitMessage.trim() || status.staged.length === 0} onClick={() => void runStatusAction("commit", () => window.entropy.gitCommit(commitMessage), "Commit created.").then((success) => { if (success) setCommitMessage(""); })}><Check /> Commit</button></div>
      <div className="git-section"><button className="git-section-title" onClick={() => setStagedOpen((open) => !open)}>{stagedOpen ? <ChevronDown /> : <ChevronRight />}<span>Staged Changes</span><small>{status.staged.length}</small></button>
        {stagedOpen && status.staged.map((change) => <GitFileRow key={`staged-${change.path}`} change={change} staged onAction={() => void stageFile(change, false)} onDiff={() => void showDiff(change, true)} />)}
      </div>
      <div className="git-section"><button className="git-section-title" onClick={() => setChangesOpen((open) => !open)}>{changesOpen ? <ChevronDown /> : <ChevronRight />}<span>Changes</span><small>{status.unstaged.length}</small></button>
        {changesOpen && status.unstaged.map((change) => <GitFileRow key={`unstaged-${change.path}`} change={change} staged={false} onAction={() => void stageFile(change, true)} onDiff={() => void showDiff(change, false)} />)}
      </div>
      {historyOpen && <div className="git-section"><button className="git-section-title" onClick={() => void toggleHistory()}><ChevronDown /><span>History</span><small>{history?.length ?? 0}</small></button>{historyError && <div className="git-error inline">{historyError}</div>}{history?.map((commit) => <div className="git-history-item" key={commit.hash}><code>{commit.shortHash}</code><span title={commit.subject}>{commit.subject}</span><small>{commit.date}</small></div>)}</div>}
      {selectedDiff && <div className="git-diff-view"><div><strong title={selectedDiff.path}>{selectedDiff.path}</strong><button onClick={() => setSelectedDiff(null)} aria-label="Close diff">×</button></div><pre>{selectedDiff.text}</pre></div>}
    </> : status && <div className="git-no-repo"><CircleDot /><p>This folder is not a Git repository.</p><button disabled={loading !== null} onClick={() => void runStatusAction("init", () => window.entropy.gitInit(), "Repository initialized.")}>Initialize Repository</button></div>}
    {loading && loading !== "status" && <div className="git-loading">Git {loading}…</div>}
    {error && <div className="git-error" role="alert">{error}</div>}
    {notice && <div className="git-notice" role="status">{notice}</div>}
  </aside>;
}

function GitFileRow({ change, staged, onAction, onDiff }: { change: Change; staged: boolean; onAction(): void; onDiff(): void }) {
  return <div className="git-file-row">
    <button className="git-file-name" title={`${change.path} · ${change.status}`} onClick={onDiff}><FileCode2 /><span>{change.path}</span><small className={`git-status-code status-${change.status.replace(/[^a-z?]/gi, "").toLowerCase()}`}>{change.status}</small></button>
    <button className="git-stage-button" title={staged ? "Unstage changes" : "Stage changes"} onClick={onAction}>{staged ? <Minus /> : <Plus />}</button>
  </div>;
}
