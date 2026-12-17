import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Bot, Check, Clipboard, LoaderCircle, MessageSquarePlus, Send, Pencil, Trash2 } from "lucide-react";
import { chatApi, type ChatMessage, type Conversation } from "../services/chatApi";

type Message = Pick<ChatMessage, "role" | "content">;
function toolStatus(name: string, args: Record<string, unknown>) {
  const file = typeof args.path === "string" ? ` ${args.path}` : "";
  if (name === "list_files") return "Listing workspace files…";
  if (name === "read_file") return `Reading${file}…`;
  if (name === "search_files") return "Searching project files…";
  if (name === "search_code") return "Searching code…";
  if (name === "get_file_info") return `Retrieving file information${file}…`;
  return "Checking workspace request…";
}
function redactToolArgs(value: unknown, key = ""): unknown {
  if (/password|secret|token|credential|private.?key|api.?key/i.test(key)) return "[REDACTED]";
  if (typeof value === "string") return /(^|[/\\])\.env(?:\.|$)|\.pem$|\.key$|id_rsa|id_ed25519|credentials/i.test(value) ? "[REDACTED]" : value;
  if (Array.isArray(value)) return value.map((item) => redactToolArgs(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([childKey, child]) => [childKey, redactToolArgs(child, childKey)]));
  return value;
}
function emitToolLog(record: Record<string, unknown>) { window.entropy.logToolEvent(record); }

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
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [toolActivity, setToolActivity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const requestRef = useRef<AbortController | null>(null);
  const refreshConversations = async () => {
    try { setConversations(await chatApi.list()); setError(null); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load conversations."); }
    finally { setListLoading(false); }
  };
  useEffect(() => { const timer = window.setTimeout(() => void refreshConversations(), 0); return () => window.clearTimeout(timer); }, []);
  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" }); }, [messages, loading, error]);
  const selectConversation = async (id: string) => {
    requestRef.current?.abort(); requestRef.current = null; setLoading(false); setError(null);
    try { const loaded = await chatApi.load(id); setConversationId(id); setMessages(loaded.messages); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load this conversation."); }
  };
  const newChat = async () => {
    requestRef.current?.abort(); requestRef.current = null; setLoading(false); setError(null);
    try { const created = await chatApi.create(); setConversationId(created.id); setMessages([]); await refreshConversations(); inputRef.current?.focus(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not create a conversation."); }
  };
  const renameConversation = async (conversation: Conversation) => {
    const title = window.prompt("Rename conversation", conversation.title)?.trim();
    if (!title || title === conversation.title) return;
    try { await chatApi.rename(conversation.id, title); await refreshConversations(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not rename conversation."); }
  };
  const deleteConversation = async (conversation: Conversation) => {
    if (!window.confirm(`Delete “${conversation.title}” and its messages?`)) return;
    try { await chatApi.delete(conversation.id); if (conversationId === conversation.id) { setConversationId(null); setMessages([]); } await refreshConversations(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not delete conversation."); }
  };

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const content = prompt.trim();
    if (!content || loading) return;
    const controller = new AbortController(); requestRef.current = controller;
    let activeConversationId = conversationId;
    if (!activeConversationId) {
      try { const created = await chatApi.create(); activeConversationId = created.id; setConversationId(created.id); }
      catch (reason) { setError(reason instanceof Error ? reason.message : "Could not create a conversation."); setLoading(false); return; }
    }
    setMessages((current) => [...current, { role: "user", content }]);
    setPrompt(""); setError(null); setLoading(true);
    try {
      let payload = await chatApi.send(activeConversationId, content, controller.signal);
      while (payload.status === "tool_calls") {
        const roundStarted = performance.now();
        const round = payload.iteration;
        emitToolLog({ event: "round_start", round, tool_count: payload.tool_calls.length });
        const results = await Promise.all(payload.tool_calls.map(async (call) => {
          if (call.validation_error) {
            emitToolLog({ event: "tool_start", round, call_id: call.id, tool: "invalid_tool", arguments: {}, status: "rejected" });
            emitToolLog({ event: "tool_complete", round, call_id: call.id, tool: "invalid_tool", duration_ms: 0, status: "failure", error: "Tool arguments were rejected" });
            return { tool_call_id: call.id, content: `Tool request rejected: ${call.validation_error}` };
          }
          const started = performance.now();
          try {
            const args = JSON.parse(call.function.arguments) as Record<string, unknown>;
            setToolActivity(toolStatus(call.function.name, args));
            emitToolLog({ event: "tool_start", round, call_id: call.id, tool: call.function.name, arguments: redactToolArgs(args) });
            const result = await window.entropy.executeWorkspaceTool(call.function.name, args);
            emitToolLog({ event: "tool_complete", round, call_id: call.id, tool: call.function.name, duration_ms: Number((performance.now() - started).toFixed(2)), status: "success" });
            return { tool_call_id: call.id, content: JSON.stringify(result) };
          } catch (reason) {
            emitToolLog({ event: "tool_complete", round, call_id: call.id, tool: call.function.name, duration_ms: Number((performance.now() - started).toFixed(2)), status: "failure", error: reason instanceof Error ? reason.name : "Tool execution failed" });
            return { tool_call_id: call.id, content: JSON.stringify({ error: reason instanceof Error ? reason.message : "Tool execution failed" }) };
          }
        }));
        emitToolLog({ event: "round_complete", round, tool_count: payload.tool_calls.length, duration_ms: Number((performance.now() - roundStarted).toFixed(2)) });
        payload = await chatApi.continue(activeConversationId, results, payload.iteration, controller.signal);
      }
      setToolActivity(null);
      setMessages((current) => [...current, { role: "assistant", content: payload.content }]);
      await refreshConversations();
    } catch (reason) { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not reach Entropy AI."); }
    finally { if (requestRef.current === controller) { requestRef.current = null; setToolActivity(null); setLoading(false); inputRef.current?.focus(); } }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); } };

  return <aside className="chat-pane">
    <header className="chat-header"><div><span className="chat-brand-icon"><Bot /></span><div><strong>Entropy AI</strong><small>Qwen coding assistant</small></div></div><button title="New chat" aria-label="New chat" onClick={() => void newChat()}><MessageSquarePlus /></button></header>
    <nav className="chat-history" aria-label="Conversation history"><div className="chat-history-heading">RECENT CHATS</div>{listLoading ? <div className="chat-history-empty">Loading conversations…</div> : conversations.length ? conversations.map((conversation) => <div className={`chat-history-row ${conversation.id === conversationId ? "selected" : ""}`} key={conversation.id}><button className="chat-history-title" title={conversation.title} onClick={() => void selectConversation(conversation.id)}>{conversation.title}</button><button title="Rename conversation" onClick={() => void renameConversation(conversation)}><Pencil /></button><button title="Delete conversation" onClick={() => void deleteConversation(conversation)}><Trash2 /></button></div>) : <div className="chat-history-empty">No saved conversations</div>}</nav>
    <div className="chat-messages" ref={scrollRef} aria-live="polite">
      {!messages.length && <div className="chat-empty"><span><Bot /></span><h2>How can I help?</h2><p>Ask a question to start a conversation.</p></div>}
      {messages.map((message, index) => <article key={index} className={`chat-message ${message.role}`}><div className="chat-avatar">{message.role === "assistant" ? <Bot /> : "You"}</div><div className="chat-bubble">{message.role === "assistant" ? <Markdown content={message.content} /> : <p>{message.content}</p>}</div></article>)}
      {loading && <article className="chat-message assistant"><div className="chat-avatar"><Bot /></div><div className="chat-bubble chat-thinking"><LoaderCircle /> {toolActivity || "Entropy AI is thinking…"}</div></article>}
      {error && <div className="chat-error" role="alert">{error}</div>}
    </div>
    <form className="chat-composer" onSubmit={(event) => void send(event)}><textarea ref={inputRef} value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={onKeyDown} placeholder="Message Entropy AI…" rows={3} disabled={loading} aria-label="Message Entropy AI" /><div><span>Enter to send · Shift+Enter for newline</span><button type="submit" disabled={!prompt.trim() || loading} title="Send message"><Send /></button></div></form>
  </aside>;
}
