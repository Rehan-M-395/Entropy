import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { Plus, Trash2, X } from "lucide-react";
import "@xterm/xterm/css/xterm.css";

type Session = { id: string; name: string; exited: boolean };
type TerminalInstance = { terminal: Terminal };

export default function TerminalPanel({ open, enabled, fontSize, onClose }: { open: boolean; enabled: boolean; fontSize: number; onClose(): void }) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const containers = useRef<Record<string, HTMLDivElement | null>>({});
  const instances = useRef(new Map<string, TerminalInstance>());
  const outputBuffer = useRef(new Map<string, string[]>());
  const [error, setError] = useState<string | null>(null);

  const removeSession = useCallback(async (id: string) => {
    try { await window.entropy.closeTerminal(id); } catch { /* process may already have exited */ }
    instances.current.get(id)?.terminal.dispose();
    instances.current.delete(id);
    outputBuffer.current.delete(id);
    setSessions((current) => current.filter((session) => session.id !== id));
    setActiveId((active) => active === id ? sessions.filter((session) => session.id !== id).at(-1)?.id ?? null : active);
  }, [sessions]);

  useEffect(() => {
    return window.entropy.onTerminalEvent(({ id, type, value }) => {
      const instance = instances.current.get(id);
      if (type === "data") {
        if (instance) instance.terminal.write(String(value));
        else outputBuffer.current.set(id, [...(outputBuffer.current.get(id) ?? []), String(value)]);
      } else if (type === "error") {
        setError(String(value));
      } else if (type === "exit") {
        instance?.terminal.write(`\r\n\x1b[90m[process exited: ${value ?? "unknown"}]\x1b[0m\r\n`);
        setSessions((current) => current.map((session) => session.id === id ? { ...session, exited: true } : session));
      }
    });
  }, []);

  useEffect(() => {
    for (const instance of instances.current.values()) instance.terminal.options.fontSize = fontSize;
  }, [fontSize]);

  useEffect(() => {
    if (!open || !activeId) return;
    const container = containers.current[activeId];
    if (!container) return;
    const instance = instances.current.get(activeId);
    if (instance) { requestAnimationFrame(() => instance.terminal.refresh(0, instance.terminal.rows - 1)); return; }
  }, [open, activeId, sessions]);

  useEffect(() => () => {
    for (const instance of instances.current.values()) instance.terminal.dispose();
    instances.current.clear();
  }, []);

  const createSession = async () => {
    setError(null);
    let terminal: Terminal | null = null;
    try {
      const currentTerminal = new Terminal({
        cursorBlink: true,
        convertEol: true,
        fontFamily: '"Cascadia Code", "SFMono-Regular", Consolas, monospace',
        fontSize,
        theme: { background: "#1e1e1e", foreground: "#d4d4d4", cursor: "#aeafad", selectionBackground: "#264f78" },
        scrollback: 5000,
      });
      terminal = currentTerminal;
      const { id } = await window.entropy.startTerminal(80, 24);
      setSessions((current) => [...current, { id, name: `Terminal ${current.length + 1}`, exited: false }]);
      setActiveId(id);
      requestAnimationFrame(() => {
        const container = containers.current[id];
        if (!container) { currentTerminal.dispose(); void window.entropy.closeTerminal(id); return; }
        currentTerminal.open(container);
        instances.current.set(id, { terminal: currentTerminal });
        currentTerminal.write(outputBuffer.current.get(id)?.join("") ?? "");
        outputBuffer.current.delete(id);
        currentTerminal.onData((data) => { void window.entropy.writeTerminal(id, data); });
        currentTerminal.focus();
      });
    } catch (reason) {
      terminal?.dispose();
      setError(reason instanceof Error ? reason.message : "Could not start terminal");
    }
  };

  const clearTerminal = () => {
    if (activeId) instances.current.get(activeId)?.terminal.clear();
  };

  return <section className={`terminal-panel ${open ? "terminal-open" : "terminal-hidden"}`} aria-label="Integrated terminal">
    <header className="terminal-header">
      <div className="terminal-tabs">{sessions.map((session) => <button key={session.id} className={session.id === activeId ? "terminal-tab active" : "terminal-tab"} onClick={() => setActiveId(session.id)}>
        {session.name}{session.exited && <span className="terminal-exited">(exited)</span>}
        <span className="terminal-tab-close" role="button" aria-label={`Close ${session.name}`} onClick={(event) => { event.stopPropagation(); void removeSession(session.id); }}><X /></span>
      </button>)}</div>
      <div className="terminal-tools"><button title="New terminal" disabled={!enabled} onClick={() => void createSession()}><Plus /></button><button title="Clear terminal" disabled={!activeId} onClick={clearTerminal}><Trash2 /></button><button title="Close terminal panel" onClick={onClose}><X /></button></div>
    </header>
    <div className="terminal-body">{sessions.map((session) => <div key={session.id} ref={(element) => { containers.current[session.id] = element; }} className="terminal-instance" style={{ display: session.id === activeId ? "block" : "none" }} />)}
      {sessions.length === 0 && <div className="terminal-empty"><span>{enabled ? "Start a shell in the current workspace." : "Open a folder before starting a terminal."}</span><button disabled={!enabled} onClick={() => void createSession()}>New Terminal</button></div>}
      {error && <div className="terminal-error" role="alert">{error}<button onClick={() => setError(null)} aria-label="Dismiss terminal error"><X /></button></div>}
    </div>
  </section>;
}
