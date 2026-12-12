import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDownToLine, CircleStop, CornerDownRight, CornerUpRight, Pause, Play, StepForward, X } from "lucide-react";

type StartRequest = { token: number; path: string };
type DapEvent = Parameters<Parameters<typeof window.entropy.onDebugEvent>[0]>[0];
type Frame = { id: number; name: string; line: number; column: number; source?: { path?: string } };
type Variable = { name: string; value: string; variablesReference: number; type?: string };

export default function DebugPanel({ open, request, breakpoints, workspaceRoot, onFrame, onClose }: { open: boolean; request: StartRequest | null; breakpoints: number[]; workspaceRoot: string; onFrame(frame: Frame): void; onClose(): void }) {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [frames, setFrames] = useState<Frame[]>([]);
  const [variables, setVariables] = useState<Variable[]>([]);
  const [consoleLines, setConsoleLines] = useState<string[]>([]);
  const [expression, setExpression] = useState("");
  const [error, setError] = useState<string | null>(null);
  const currentId = useRef<string | null>(null);
  const bufferedEvents = useRef<DapEvent[]>([]);
  const launchPath = useRef<string | null>(null);

  const send = useCallback(async (command: string, args: Record<string, unknown> = {}) => {
    if (!currentId.current) return null;
    try { return await window.entropy.debugRequest(currentId.current, command, args); }
    catch (reason) { setError(reason instanceof Error ? reason.message : `Debug request failed: ${command}`); return null; }
  }, []);

  const handleEvent = useCallback(async (event: DapEvent) => {
    const message = event.message;
    if (message.type === "event" && message.event === "initialized") {
      const sourcePath = launchPath.current;
      if (sourcePath) await send("setBreakpoints", { source: { path: sourcePath }, breakpoints: breakpoints.map((line) => ({ line })), sourceModified: false });
      await send("configurationDone", {});
    } else if (message.type === "event" && message.event === "stopped") {
      setRunning(false);
      const stopped = message.body as { threadId?: number } | undefined;
      const threadId = stopped?.threadId ?? 1;
      const stack = await send("stackTrace", { threadId, startFrame: 0, levels: 30 });
      const newFrames = (stack?.body?.stackFrames ?? []) as Frame[];
      setFrames(newFrames);
      const frame = newFrames[0];
      if (frame) {
        onFrame(frame);
        const scopes = await send("scopes", { frameId: frame.id });
        const scope = (scopes?.body?.scopes as Array<{ variablesReference: number }> | undefined)?.[0];
        if (scope) {
          const values = await send("variables", { variablesReference: scope.variablesReference });
          setVariables((values?.body?.variables ?? []) as Variable[]);
        }
      }
    } else if (message.type === "event" && message.event === "continued") setRunning(true);
    else if (message.type === "event" && message.event === "terminated") { setRunning(false); setSessionId(null); currentId.current = null; }
    else if (message.type === "event" && message.event === "output") {
      const body = message.body as { output?: string } | undefined;
      const output = body?.output;
      if (output) setConsoleLines((lines) => [...lines.slice(-399), output]);
    }
  }, [breakpoints, onFrame, send]);

  useEffect(() => window.entropy.onDebugEvent((event) => {
    if (event.id !== currentId.current) { bufferedEvents.current.push(event); return; }
    void handleEvent(event);
  }), [handleEvent]);
  useEffect(() => window.entropy.onDebugOutput((event) => { if (event.id === currentId.current) setConsoleLines((lines) => [...lines.slice(-399), event.text]); }), []);
  useEffect(() => window.entropy.onDebugEnded((event) => { if (event.id === currentId.current) { currentId.current = null; setSessionId(null); setRunning(false); } }), []);

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    const start = async () => {
      if (currentId.current) await window.entropy.debugRequest(currentId.current, "disconnect", { terminateDebuggee: true }).catch(() => {});
      setError(null); setConsoleLines([]); setFrames([]); setVariables([]); setSessionId(null); currentId.current = null;
      launchPath.current = null;
      try {
        const started = await window.entropy.startDebug(request.path);
        if (cancelled) return;
        currentId.current = started.id; setSessionId(started.id);
        launchPath.current = started.filePath;
        const extension = request.path.split(".").pop()?.toLowerCase();
        const launch = { program: started.filePath, cwd: workspaceRoot, args: [], stopOnEntry: false, console: "internalConsole", justMyCode: true };
        const launchRequest = send("launch", extension === "py" ? { ...launch, name: "Python", type: "python", request: "launch" } : { ...launch, name: "Node.js", type: "pwa-node", request: "launch" });
        for (const event of bufferedEvents.current.splice(0)) if (event.id === started.id) await handleEvent(event);
        const response = await launchRequest;
        if (!response) return;
        setRunning(true);
      } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not start debugging"); }
    };
    void start();
    return () => { cancelled = true; };
  }, [handleEvent, request, send, workspaceRoot]);

  useEffect(() => {
    if (sessionId && launchPath.current) void send("setBreakpoints", { source: { path: launchPath.current }, breakpoints: breakpoints.map((line) => ({ line })), sourceModified: false });
  }, [breakpoints, send, sessionId]);

  const stop = async () => { await send("disconnect", { terminateDebuggee: true, restart: false }); setSessionId(null); currentId.current = null; setRunning(false); };
  const evaluate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!expression) return;
    const frameId = frames[0]?.id;
    const result = await send("evaluate", { expression, context: "repl", frameId });
    const body = result?.body as { result?: string; type?: string } | undefined;
    setConsoleLines((lines) => [...lines.slice(-399), `> ${expression}\n${body?.result ?? "(no result)"}\n`]); setExpression("");
  };

  return <section className={`debug-panel ${open ? "debug-open" : "debug-hidden"}`} aria-label="Debugger">
    <header className="debug-header"><strong>DEBUG CONSOLE</strong><span>{sessionId ? "Connected" : "Idle"}</span><div className="debug-actions"><button title="Continue" disabled={!sessionId || running} onClick={() => void send("continue", { threadId: 1 })}><Play /></button><button title="Pause" disabled={!sessionId || !running} onClick={() => void send("pause", { threadId: 1 })}><Pause /></button><button title="Step over" disabled={!sessionId || running} onClick={() => void send("next", { threadId: 1, singleThread: true })}><StepForward /></button><button title="Step into" disabled={!sessionId || running} onClick={() => void send("stepIn", { threadId: 1, singleThread: true })}><CornerDownRight /></button><button title="Step out" disabled={!sessionId || running} onClick={() => void send("stepOut", { threadId: 1, singleThread: true })}><CornerUpRight /></button><button title="Stop debugging" disabled={!sessionId} onClick={() => void stop()}><CircleStop /></button><button title="Close panel" onClick={onClose}><X /></button></div></header>
    <div className="debug-content"><aside><h3>CALL STACK</h3>{frames.map((frame) => <div className="debug-row" key={frame.id}>{frame.name}<small>{frame.source?.path}:{frame.line}</small></div>)}<h3>VARIABLES</h3>{variables.map((variable) => <div className="debug-row" key={variable.name}><b>{variable.name}</b>: {variable.value}</div>)}</aside><div className="debug-console">{consoleLines.map((line, index) => <pre key={index}>{line}</pre>)}{error && <div className="debug-error">{error}</div>}</div></div>
    <form className="debug-evaluate" onSubmit={(event) => void evaluate(event)}><input aria-label="Debug expression" placeholder="Evaluate expression" value={expression} onChange={(event) => setExpression(event.target.value)} disabled={!sessionId} /><button disabled={!sessionId || !expression}><ArrowDownToLine /></button></form>
  </section>;
}
