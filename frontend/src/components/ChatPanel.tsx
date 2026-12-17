import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Bot, Check, Clipboard, LoaderCircle, MessageSquarePlus, Send } from "lucide-react";

type Message = { role: "user" | "assistant"; content: string };
const API_BASE = (import.meta.env.VITE_ENTROPY_API_URL || "http://localhost:8000").replace(/\/$/, "");

function highlight(code: string) {
  const keywords = /\b(const|let|var|function|return|if|else|for|while|class|import|from|export|async|await|def|print|true|false|null|None|new|throw|try|catch|interface|type)\b/g;
  const parts = code.split(/(\/\/[^\n]*|#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b(?:const|let|var|function|return|if|else|for|while|class|import|from|export|async|await|def|print|true|false|null|None|new|throw|try|catch|interface|type)\b)/g);
  return parts.map((part, index) => {
    let kind = "";
    if (/^(\/\/|#)/.test(part)) kind = "comment";
    else if (/^["'`]/.test(part)) kind = "string";
    else if (/^\d/.test(part)) kind = "number";
    else if (keywords.test(part)) kind = "keyword";
    keywords.lastIndex = 0;
    return kind ? <span className={`chat-token-${kind}`} key={index}>{part}</span> : part;
  });
}

function Inline({ text }: { text: string }) {
  const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g;
  return <>{text.split(pattern).map((part, index) => {
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (link) {
      const safeUrl = /^(https?:|mailto:)/i.test(link[2]) ? link[2] : undefined;
      return safeUrl ? <a key={index} href={safeUrl} target="_blank" rel="noreferrer">{link[1]}</a> : link[1];
    }
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("*") && part.endsWith("*")) return <em key={index}>{part.slice(1, -1)}</em>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    return part;
  })}</>;
}

function Markdown({ content }: { content: string }) {
  const blocks = content.split(/```([^\n]*)\n([\s\S]*?)```/g);
  const rendered: ReactNode[] = [];
  for (let index = 0; index < blocks.length; index += 3) {
    const prose = blocks[index];
    if (prose) {
      const lines = prose.trim().split("\n");
      let list: string[] = [];
      const flushList = () => { if (list.length) { rendered.push(<ul key={`ul-${index}-${rendered.length}`}>{list.map((item, itemIndex) => <li key={itemIndex}><Inline text={item} /></li>)}</ul>); list = []; } };
      lines.forEach((line, lineIndex) => {
        const bullet = line.match(/^\s*[-*+]\s+(.+)/);
        if (bullet) { list.push(bullet[1]); return; }
        flushList();
        const heading = line.match(/^(#{1,4})\s+(.+)/);
        if (heading) rendered.push(<div className={`chat-md-heading level-${heading[1].length}`} key={`${index}-${lineIndex}`}><Inline text={heading[2]} /></div>);
        else if (line.trim()) rendered.push(<p key={`${index}-${lineIndex}`}><Inline text={line} /></p>);
      });
      flushList();
    }
    if (index + 1 < blocks.length) rendered.push(<CodeBlock key={`code-${index}`} code={blocks[index + 2]} language={blocks[index + 1].trim()} />);
  }
  return <div className="chat-markdown">{rendered}</div>;
}

function CodeBlock({ code, language }: { code: string; language: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(code); setCopied(true); window.setTimeout(() => setCopied(false), 1400); } catch { /* Clipboard access can be unavailable in some desktop contexts. */ }
  };
  return <div className="chat-code"><div className="chat-code-header"><span>{language || "code"}</span><button onClick={() => void copy()} title="Copy code">{copied ? <Check /> : <Clipboard />}{copied ? "Copied" : "Copy"}</button></div><pre><code>{highlight(code)}</code></pre></div>;
}

export default function ChatPanel() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" }); }, [messages, loading, error]);

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const content = prompt.trim();
    if (!content || loading) return;
    const history = messages.map(({ role, content: text }) => ({ role, content: text }));
    const controller = new AbortController(); requestRef.current = controller;
    setMessages((current) => [...current, { role: "user", content }]);
    setPrompt(""); setError(null); setLoading(true);
    try {
      const response = await fetch(`${API_BASE}/api/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messages: [...history, { role: "user", content }] }), signal: controller.signal });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(payload.detail || `Chat request failed (${response.status})`);
      if (typeof payload.content !== "string") throw new Error("The inference server returned an invalid response.");
      setMessages((current) => [...current, { role: "assistant", content: payload.content }]);
    } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof TypeError ? "Could not connect to Entropy AI. Check that the backend is running and VITE_ENTROPY_API_URL is correct." : reason instanceof Error ? reason.message : "Could not reach Entropy AI."); }
    finally { if (requestRef.current === controller) { requestRef.current = null; setLoading(false); inputRef.current?.focus(); } }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); } };

  return <aside className="chat-pane">
    <header className="chat-header"><div><span className="chat-brand-icon"><Bot /></span><div><strong>Entropy AI</strong><small>Qwen coding assistant</small></div></div><button title="New chat" aria-label="New chat" onClick={() => { requestRef.current?.abort(); requestRef.current = null; setMessages([]); setPrompt(""); setError(null); setLoading(false); inputRef.current?.focus(); }}><MessageSquarePlus /></button></header>
    <div className="chat-messages" ref={scrollRef} aria-live="polite">
      {!messages.length && <div className="chat-empty"><span><Bot /></span><h2>How can I help?</h2><p>Ask a question to start a conversation.</p></div>}
      {messages.map((message, index) => <article key={index} className={`chat-message ${message.role}`}><div className="chat-avatar">{message.role === "assistant" ? <Bot /> : "You"}</div><div className="chat-bubble">{message.role === "assistant" ? <Markdown content={message.content} /> : <p>{message.content}</p>}</div></article>)}
      {loading && <article className="chat-message assistant"><div className="chat-avatar"><Bot /></div><div className="chat-bubble chat-thinking"><LoaderCircle /> Entropy AI is thinking…</div></article>}
      {error && <div className="chat-error" role="alert">{error}</div>}
    </div>
    <form className="chat-composer" onSubmit={(event) => void send(event)}><textarea ref={inputRef} value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={onKeyDown} placeholder="Message Entropy AI…" rows={3} disabled={loading} aria-label="Message Entropy AI" /><div><span>Enter to send · Shift+Enter for newline</span><button type="submit" disabled={!prompt.trim() || loading} title="Send message"><Send /></button></div></form>
  </aside>;
}
