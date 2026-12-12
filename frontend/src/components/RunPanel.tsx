import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Play, RotateCcw, Send, Square, Trash2, X } from "lucide-react";

type RunRequest = { token: number; path: string };
type RunOutput = { stream: "stdout" | "stderr" | "system"; text: string };
type RunEvent = Parameters<Parameters<typeof window.entropy.onRunEvent>[0]>[0];

const OUTPUT_LIMIT = 1024 * 1024;

export default function RunPanel({ open, request, onClose }: { open: boolean; request: RunRequest | null; onClose(): void }) {
  const [targetPath, setTargetPath] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [runState, setRunState] = useState<"idle" | "starting" | "running" | "stopping" | "exited">("idle");
  const [output, setOutput] = useState<RunOutput[]>([]);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const currentId = useRef<string | null>(null);
  const startPending = useRef(false);
  const bufferedEvents = useRef<RunEvent[]>([]);

  const receiveEvent = useCallback((event: RunEvent) => {
    if (event.id !== currentId.current) {
      if (startPending.current) bufferedEvents.current.push(event);
      return;
    }
    if (event.type === "data") {
      const text = String(event.value ?? "");
      setOutput((current) => {
        const next = [...current, { stream: event.stream, text }];
        let size = next.reduce((total, item) => total + item.text.length, 0);
        while (size > OUTPUT_LIMIT && next.length) size -= next.shift()!.text.length;
        return next;
      });
    } else if (event.type === "error") {
      setOutput((current) => [...current, { stream: "stderr", text: `${String(event.value)}\n` }]);
      setError(String(event.value));
    } else {
      const details = event.value as { code: number | null; signal: string | null } | null;
      setRunState("exited");
      setOutput((current) => [...current, { stream: "system", text: `\nProcess finished${details?.code !== null && details?.code !== undefined ? ` with exit code ${details.code}` : ""}${details?.signal ? ` (${details.signal})` : ""}.\n` }]);
    }
  }, []);

  useEffect(() => window.entropy.onRunEvent(receiveEvent), [receiveEvent]);

  const startFile = useCallback(async (filePath: string) => {
    if (currentId.current) {
      try { await window.entropy.stopRun(currentId.current); } catch { /* previous process may have exited */ }
    }
    currentId.current = null;
    startPending.current = true;
    bufferedEvents.current = [];
    setTargetPath(filePath);
    setOutput([]);
    setError(null);
    setInput("");
    setRunId(null);
    setRunState("starting");
    try {
      const started = await window.entropy.startRun(filePath);
      currentId.current = started.id;
      setRunId(started.id);
      setRunState("running");
      for (const event of bufferedEvents.current) if (event.id === started.id) receiveEvent(event);
      bufferedEvents.current = [];
    } catch (reason) {
      setRunState("exited");
      setError(reason instanceof Error ? reason.message : "Could not start this file");
      setOutput([{ stream: "stderr", text: `${reason instanceof Error ? reason.message : "Could not start this file"}\n` }]);
    } finally {
      startPending.current = false;
    }
  }, [receiveEvent]);

  useEffect(() => {
    if (!request) return;
    const timer = window.setTimeout(() => void startFile(request.path), 0);
    return () => window.clearTimeout(timer);
  }, [request, startFile]);

  const stop = async () => {
    if (!runId) return;
    setRunState("stopping");
    try { await window.entropy.stopRun(runId); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not stop process"); }
  };

  const sendInput = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!runId || !input) return;
    void window.entropy.writeRunInput(runId, `${input}\n`).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not send input"));
    setInput("");
  };

  const clear = () => { setOutput([]); setError(null); };
  const canRun = targetPath !== null;

  return <section className={`run-panel ${open ? "run-open" : "run-hidden"}`} aria-label="Run output">
    <header className="run-header"><div className="run-heading"><strong>RUN</strong>{targetPath && <span title={targetPath}>{targetPath}</span>}<i className={`run-indicator ${runState}`} /></div><div className="run-tools">
      {targetPath && <button title="Run again" disabled={runState === "starting" || runState === "running" || runState === "stopping"} onClick={() => void startFile(targetPath)}><RotateCcw /></button>}
      <button title="Clear output" onClick={clear}><Trash2 /></button>
      <button title="Close panel" onClick={onClose}><X /></button>
    </div></header>
    <div className="run-output" aria-live="polite">{output.length ? output.map((part, index) => <span className={`run-output-${part.stream}`} key={`${index}-${part.text.slice(0, 12)}`}>{part.text}</span>) : <div className="run-empty">{canRun ? "Run output will appear here." : "Open a JavaScript, Python, Go, or POSIX shell file and press Run."}<span><Play /> Run starts the active editor file.</span></div>}</div>
    {runId && <form className="run-input" onSubmit={sendInput}><input value={input} onChange={(event) => setInput(event.target.value)} placeholder="Send input to the running process…" disabled={runState !== "running"} aria-label="Process input" /><button disabled={!input || runState !== "running"} title="Send input"><Send /></button><button type="button" disabled={runState !== "running"} title="Stop process" onClick={() => void stop()}><Square /></button></form>}
    {error && <div className="run-error" role="alert">{error}</div>}
  </section>;
}
