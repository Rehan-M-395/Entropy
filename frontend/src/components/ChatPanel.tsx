import { RequestToolCache } from "../services/requestToolCache";
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { Bot, Check, Clipboard, ImagePlus, LoaderCircle, MessageSquarePlus, Send, Pencil, Trash2, X } from "lucide-react";
import { chatApi, type ChatAttachment, type ChatMessage, type Conversation } from "../services/chatApi";
import { clipboardImageFiles, detectImageType, droppedImageFiles, imageFileProblem, imageFingerprint, IMAGE_MAX_BYTES, IMAGE_MAX_COUNT, IMAGE_TYPES } from "../services/imageInput.mjs";
import WorkspaceChangeReview from "./WorkspaceChangeReview";
import CommandReviewPanel from "./CommandReviewPanel";
import type { AICommandProposal, WorkspaceChangeProposal } from "../types/electron";

type Message = Pick<ChatMessage, "role" | "content"> & { id?: string; attachments?: ChatAttachment[] };
type PendingImage = { id: string; file: File; mediaType: string; url: string };
function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const value = String(reader.result || "");
      const comma = value.indexOf(",");
      if (comma < 0) reject(new Error(`Could not encode ${file.name}`));
      else resolve(value.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}
type ApprovalMode = "ask" | "review" | "auto";
type ToolDecision = (content: string) => void;
type CommandApprovalMode = "ask" | "review" | "auto";
type ChatPanelProps = {
  approvalMode: ApprovalMode;
  commandApprovalMode: CommandApprovalMode;
  workspacePath: string | null;
  projectId: string | null;
  onAcceptProposal(proposal: WorkspaceChangeProposal): Promise<WorkspaceChangeProposal>;
};
function toolStatus(name: string, args: Record<string, unknown>) {
  const file = typeof args.path === "string" ? ` ${args.path}` : "";
  if (name === "list_files") return "Listing workspace files…";
  if (name === "read_file") return `Reading${file}…`;
  if (name === "search_files") return "Searching project files…";
  if (name === "search_code") return "Searching code…";
  if (name === "get_file_info") return `Retrieving file information${file}…`;
  if (name === "create_file") return `Creating${file}…`;
  if (name === "edit_file") return `Updating${file}…`;
  if (name === "run_command") return "Preparing command for approval…";
  if (name === "get_terminal_output") return "Retrieving command output…";
  if (name === "stop_command") return "Stopping command…";
  return "Checking workspace request…";
}
function commandResultForModel(proposal: AICommandProposal) {
  return {
    proposal_id: proposal.proposal_id,
    working_directory: proposal.working_directory,
    status: proposal.status,
    ...(proposal.process_id ? { process_id: proposal.process_id } : {}),
    ...(proposal.stdout ? { stdout: proposal.stdout } : {}),
    ...(proposal.stderr ? { stderr: proposal.stderr } : {}),
    ...(proposal.exit_code !== undefined ? { exit_code: proposal.exit_code } : {}),
    ...(proposal.error ? { error: proposal.error } : {}),
    executed: proposal.status !== "pending" && proposal.status !== "rejected",
  };
}
function redactToolArgs(value: unknown, key = ""): unknown {
  if (/password|secret|token|credential|private.?key|api.?key|^content$|^command$/i.test(key)) return "[REDACTED]";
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

export default function ChatPanel({ approvalMode, commandApprovalMode, workspacePath, projectId, onAcceptProposal }: ChatPanelProps) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [prompt, setPrompt] = useState("");
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const [loading, setLoading] = useState(false);
  const [toolActivity, setToolActivity] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<WorkspaceChangeProposal[]>([]);
  const [busyProposalIds, setBusyProposalIds] = useState<Set<string>>(new Set());
  const [commandProposals, setCommandProposals] = useState<AICommandProposal[]>([]);
  const [busyCommandIds, setBusyCommandIds] = useState<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const pendingImageUrlsRef = useRef<string[]>([]);
  useEffect(() => { pendingImageUrlsRef.current = pendingImages.map((image) => image.url); }, [pendingImages]);
  useEffect(() => () => pendingImageUrlsRef.current.forEach((url) => URL.revokeObjectURL(url)), []);
  const requestRef = useRef<AbortController | null>(null);
  const proposalWaiters = useRef(new Map<string, ToolDecision>());
  const commandWaiters = useRef(new Map<string, ToolDecision>());
  const commandProposalsRef = useRef<AICommandProposal[]>([]);
  const recordedCommandEvents = useRef(new Set<string>());
  useEffect(() => { commandProposalsRef.current = commandProposals; }, [commandProposals]);
  const refreshConversations = useCallback(async () => {
    try { setConversations(await chatApi.list(projectId)); setError(null); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load conversations."); }
    finally { setListLoading(false); }
  }, [projectId]);
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const items = await chatApi.list(projectId);
          if (!active) return;
          setConversations(items);
          const latest = items[0];
          if (latest) {
            const loaded = await chatApi.load(latest.id, projectId);
            if (!active) return;
            setConversationId(latest.id);
            setMessages(loaded.messages);
          }
          setError(null);
        } catch (reason) {
          if (active) setError(reason instanceof Error ? reason.message : "Could not load project chat history.");
        } finally { if (active) setListLoading(false); }
      })();
    }, 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [projectId]);
  useEffect(() => () => requestRef.current?.abort(), []);
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (!workspacePath) { setProposals([]); return; }
      void window.entropy.listWorkspaceProposals().then((items) => { if (active) setProposals(items); }).catch(() => {});
    }, 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [workspacePath]);
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      if (!workspacePath) { setCommandProposals([]); return; }
      void window.entropy.listAICommandProposals().then((items) => { if (active) setCommandProposals(items); }).catch(() => {});
    }, 0);
    const unsubscribe = window.entropy.onAICommandEvent((event) => {
      if (["completed", "stopped", "timeout", "failed"].includes(event.status) && !recordedCommandEvents.current.has(`${event.proposal_id}:${event.status}`)) {
        const existing = commandProposalsRef.current.find((item) => item.proposal_id === event.proposal_id);
        if (existing?.conversation_id) {
          recordedCommandEvents.current.add(`${event.proposal_id}:${event.status}`);
          void chatApi.commandOutcome(existing.conversation_id, existing.proposal_id, existing.working_directory, event.status, projectId, event.exit_code, event.process_id).then(() => refreshConversations()).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not record the command result"));
        }
      }
      setCommandProposals((current) => current.map((item) => {
        if (item.proposal_id !== event.proposal_id) return item;
        return { ...item, status: event.status as AICommandProposal["status"], ...(event.exit_code !== undefined ? { exit_code: event.exit_code } : {}), ...(event.error ? { error: event.error } : {}), ...(event.stream === "stdout" ? { stdout: `${item.stdout || ""}${event.value || ""}` } : {}), ...(event.stream === "stderr" ? { stderr: `${item.stderr || ""}${event.value || ""}` } : {}) };
      }));
    });
    return () => { active = false; window.clearTimeout(timer); unsubscribe(); };
  }, [projectId, refreshConversations, workspacePath]);
  useEffect(() => { scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" }); }, [messages, loading]);
  const selectConversation = async (id: string) => {
    requestRef.current?.abort(); requestRef.current = null; setLoading(false); setError(null);
    try { const loaded = await chatApi.load(id, projectId); setConversationId(id); setMessages(loaded.messages); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not load this conversation."); }
  };
  const newChat = async () => {
    requestRef.current?.abort(); requestRef.current = null; setLoading(false); setError(null);
    try { const created = await chatApi.create(projectId); setConversationId(created.id); setMessages([]); await refreshConversations(); inputRef.current?.focus(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not create a conversation."); }
  };
  const renameConversation = async (conversation: Conversation) => {
    const title = window.prompt("Rename conversation", conversation.title)?.trim();
    if (!title || title === conversation.title) return;
    try { await chatApi.rename(conversation.id, title, projectId); await refreshConversations(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not rename conversation."); }
  };
  const deleteConversation = async (conversation: Conversation) => {
    if (!window.confirm(`Delete “${conversation.title}” and its messages?`)) return;
    try { await chatApi.delete(conversation.id, projectId); if (conversationId === conversation.id) { setConversationId(null); setMessages([]); } await refreshConversations(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not delete conversation."); }
  };

  const addImages = async (files: FileList | File[]) => {
    const incoming = Array.from(files);
    if (!incoming.length) return;
    const accepted: PendingImage[] = [];
    const seen = new Set(pendingImages.map((item) => imageFingerprint(item.file)));
    const failures: string[] = [];
    for (const file of incoming) {
      const fingerprint = imageFingerprint(file);
      const totalBytes = pendingImages.reduce((total, item) => total + item.file.size, 0) + accepted.reduce((total, item) => total + item.file.size, 0);
      const problem = imageFileProblem(file, { count: pendingImages.length + accepted.length, totalBytes, duplicate: seen.has(fingerprint) });
      if (problem) { failures.push(problem); continue; }
      try {
        const mediaType = await detectImageType(file);
        if (!IMAGE_TYPES.has(mediaType)) { failures.push(`${file.name} is not a PNG, JPG, JPEG, or WEBP image.`); continue; }
        const bitmap = await createImageBitmap(file);
        const validDimensions = bitmap.width <= 8192 && bitmap.height <= 8192 && bitmap.width * bitmap.height <= 12_000_000;
        bitmap.close();
        if (!validDimensions) { failures.push(`${file.name} dimensions exceed the supported limit.`); continue; }
        accepted.push({ id: crypto.randomUUID(), file, mediaType, url: URL.createObjectURL(file) });
        seen.add(fingerprint);
      } catch { failures.push(`${file.name} is corrupted or cannot be previewed.`); }
    }
    if (accepted.length) setPendingImages((current) => [...current, ...accepted]);
    setError(failures.length ? failures.join(" ") : null);
  };
  const removePendingImage = (id: string) => setPendingImages((current) => {
    const removed = current.find((item) => item.id === id);
    if (removed) URL.revokeObjectURL(removed.url);
    return current.filter((item) => item.id !== id);
  });
  const onPasteImages = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = clipboardImageFiles(event.clipboardData.items);
    if (files.length) { event.preventDefault(); void addImages(files); }
  };
  const onDropImages = (event: DragEvent<HTMLElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    void addImages(droppedImageFiles(event.dataTransfer.files));
  };

  const send = async (event?: FormEvent) => {
    event?.preventDefault();
    const content = prompt.trim();
    const images = [...pendingImages];
    if ((!content && !images.length) || loading || listLoading) return;
    const controller = new AbortController(); requestRef.current = controller;
    let activeConversationId = conversationId;
    if (!activeConversationId) {
      try { const created = await chatApi.create(projectId); activeConversationId = created.id; setConversationId(created.id); }
      catch (reason) { setError(reason instanceof Error ? reason.message : "Could not create a conversation."); setLoading(false); return; }
    }
    const localMessageId = crypto.randomUUID();
    setMessages((current) => [...current, { id: localMessageId, role: "user", content, attachments: images.map((image) => ({ id: image.id, filename: image.file.name, media_type: image.mediaType, size: image.file.size, url: image.url })) }]);
    setError(null); setLoading(true);
    try {
      const toolCache = new RequestToolCache();
      const requestImages = await Promise.all(images.map(async (image) => ({ filename: image.file.name, media_type: image.mediaType, data: await fileToBase64(image.file) })));
      let payload = await chatApi.send(activeConversationId, content, projectId, controller.signal, requestImages);
      if (payload.user_attachments) {
        setMessages((current) => current.map((message) => message.id === localMessageId ? { ...message, attachments: payload.user_attachments } : message));
        images.forEach((image) => URL.revokeObjectURL(image.url));
        setPendingImages((current) => current.filter((image) => !images.some((sent) => sent.id === image.id)));
      }
      setPrompt("");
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
            const result = await toolCache.execute(call.function.name, args, () => window.entropy.executeWorkspaceTool(call.function.name, args, { conversationId: activeConversationId ?? undefined, projectId: projectId ?? undefined }));
            emitToolLog({ event: "tool_complete", round, call_id: call.id, tool: call.function.name, duration_ms: Number((performance.now() - started).toFixed(2)), status: "success" });
            if (call.function.name === "run_command" && result && typeof result === "object" && "proposal_id" in result) {
              const proposal = { ...(result as AICommandProposal), conversation_id: activeConversationId };
              setCommandProposals((current) => [...current.filter((item) => item.proposal_id !== proposal.proposal_id), proposal]);
              if (proposal.status === "pending" && commandApprovalMode === "ask") {
                setToolActivity(`Waiting for command approval: ${proposal.working_directory}`);
                const content = await new Promise<string>((resolve) => commandWaiters.current.set(proposal.proposal_id, resolve));
                return { tool_call_id: call.id, content };
              }
              return { tool_call_id: call.id, content: JSON.stringify(commandResultForModel(proposal)) };
            }
            if (isProposalResult(result)) {
              const proposal = { ...result, conversation_id: activeConversationId ?? undefined };
              setProposals((current) => [...current.filter((item) => item.proposal_id !== proposal.proposal_id), proposal]);
              if (approvalMode === "ask" && proposal.status === "pending") {
                setToolActivity(`Waiting for approval: ${proposal.path}`);
                const content = await new Promise<string>((resolve) => proposalWaiters.current.set(proposal.proposal_id, resolve));
                return { tool_call_id: call.id, content };
              }
              return { tool_call_id: call.id, content: JSON.stringify({ proposal_id: proposal.proposal_id, path: proposal.path, change_type: proposal.change_type, status: proposal.status, applied: proposal.status === "accepted" }) };
            }
            return { tool_call_id: call.id, content: JSON.stringify(result) };
          } catch (reason) {
            emitToolLog({ event: "tool_complete", round, call_id: call.id, tool: call.function.name, duration_ms: Number((performance.now() - started).toFixed(2)), status: "failure", error: reason instanceof Error ? reason.name : "Tool execution failed" });
            return { tool_call_id: call.id, content: JSON.stringify({ error: reason instanceof Error ? reason.message : "Tool execution failed" }) };
          }
        }));
        emitToolLog({ event: "round_complete", round, tool_count: payload.tool_calls.length, duration_ms: Number((performance.now() - roundStarted).toFixed(2)) });
        payload = await chatApi.continue(activeConversationId, results, payload.iteration, projectId, controller.signal);
      }
      setToolActivity(null);
      setMessages((current) => [...current, { role: "assistant", content: payload.content }]);
      await refreshConversations();
    } catch (reason) {
      setMessages((current) => current.filter((message) => message.id !== localMessageId));
      setPrompt(content);
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not reach Entropy AI.");
    }
    finally { if (requestRef.current === controller) { requestRef.current = null; setToolActivity(null); setLoading(false); inputRef.current?.focus(); } }
  };
  const setProposalStatus = (proposalId: string, status: WorkspaceChangeProposal["status"]) => {
    setProposals((current) => current.map((proposal) => proposal.proposal_id === proposalId ? { ...proposal, status } : proposal));
  };
  const recordOutcome = async (proposal: WorkspaceChangeProposal, status: "accepted" | "rejected" | "conflict" | "failed") => {
    if (!proposal.conversation_id || proposalWaiters.current.has(proposal.proposal_id)) return;
    try {
      await chatApi.proposalOutcome(proposal.conversation_id, proposal.proposal_id, proposal.path, status, projectId);
      await refreshConversations();
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not record the file-change decision"); }
  };
  const acceptProposal = async (proposal: WorkspaceChangeProposal) => {
    setBusyProposalIds((current) => new Set(current).add(proposal.proposal_id));
    try {
      const accepted = await onAcceptProposal(proposal);
      setProposalStatus(proposal.proposal_id, "accepted");
      const waiter = proposalWaiters.current.get(proposal.proposal_id);
      if (waiter) {
        proposalWaiters.current.delete(proposal.proposal_id);
        waiter(JSON.stringify({ proposal_id: proposal.proposal_id, path: proposal.path, status: "accepted", applied: true }));
      } else await recordOutcome(proposal, "accepted");
      return accepted;
    } catch (reason) {
      const current = await window.entropy.listWorkspaceProposals().catch(() => []);
      const latest = current.find((item) => item.proposal_id === proposal.proposal_id);
      if (latest) setProposals((items) => items.map((item) => item.proposal_id === proposal.proposal_id ? latest : item));
      else setProposalStatus(proposal.proposal_id, "failed");
      if (latest?.status === "conflict" || latest?.status === "failed" || !latest) {
        const terminalStatus = latest?.status === "conflict" ? "conflict" : "failed";
        const waiter = proposalWaiters.current.get(proposal.proposal_id);
        if (waiter) {
          proposalWaiters.current.delete(proposal.proposal_id);
          waiter(JSON.stringify({ proposal_id: proposal.proposal_id, path: proposal.path, status: terminalStatus, error: reason instanceof Error ? reason.message : "Proposal could not be applied" }));
        } else if (latest) await recordOutcome(latest, terminalStatus);
      }
      setError(reason instanceof Error ? reason.message : "Could not apply this proposal");
      return proposal;
    } finally { setBusyProposalIds((current) => { const next = new Set(current); next.delete(proposal.proposal_id); return next; }); }
  };
  const rejectProposal = async (proposal: WorkspaceChangeProposal) => {
    setBusyProposalIds((current) => new Set(current).add(proposal.proposal_id));
    try {
      await window.entropy.rejectWorkspaceProposal(proposal.proposal_id);
      setProposalStatus(proposal.proposal_id, "rejected");
      const waiter = proposalWaiters.current.get(proposal.proposal_id);
      if (waiter) {
        proposalWaiters.current.delete(proposal.proposal_id);
        waiter(JSON.stringify({ proposal_id: proposal.proposal_id, path: proposal.path, status: "rejected", applied: false }));
      } else await recordOutcome(proposal, "rejected");
    } catch (reason) {
      const waiter = proposalWaiters.current.get(proposal.proposal_id);
      if (waiter) {
        proposalWaiters.current.delete(proposal.proposal_id);
        waiter(JSON.stringify({ proposal_id: proposal.proposal_id, path: proposal.path, status: "failed", error: reason instanceof Error ? reason.message : "Proposal could not be rejected" }));
      }
      setError(reason instanceof Error ? reason.message : "Could not reject this proposal");
    }
    finally { setBusyProposalIds((current) => { const next = new Set(current); next.delete(proposal.proposal_id); return next; }); }
  };
  const acceptAll = async () => {
    for (const proposal of proposals.filter((item) => item.status === "pending")) await acceptProposal(proposal);
  };
  const updateCommand = (proposal: AICommandProposal) => setCommandProposals((current) => current.map((item) => item.proposal_id === proposal.proposal_id ? { ...item, ...proposal } : item));
  const recordCommandOutcome = async (proposal: AICommandProposal, status: string, exitCode?: number | null, processId?: string) => {
    if (!proposal.conversation_id || commandWaiters.current.has(proposal.proposal_id)) return;
    try { await chatApi.commandOutcome(proposal.conversation_id, proposal.proposal_id, proposal.working_directory, status, projectId, exitCode, processId); await refreshConversations(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Could not record the command decision"); }
  };
  const acceptCommand = async (proposal: AICommandProposal) => {
    setBusyCommandIds((current) => new Set(current).add(proposal.proposal_id));
    try {
      const accepted = await window.entropy.acceptAICommandProposal(proposal.proposal_id);
      updateCommand(accepted);
      const waiter = commandWaiters.current.get(proposal.proposal_id);
      if (waiter) { commandWaiters.current.delete(proposal.proposal_id); waiter(JSON.stringify(commandResultForModel(accepted))); }
      else await recordCommandOutcome(accepted, accepted.status, accepted.exit_code, accepted.process_id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not start the approved command"); }
    finally { setBusyCommandIds((current) => { const next = new Set(current); next.delete(proposal.proposal_id); return next; }); }
  };
  const rejectCommand = async (proposal: AICommandProposal) => {
    setBusyCommandIds((current) => new Set(current).add(proposal.proposal_id));
    try {
      const rejected = await window.entropy.rejectAICommandProposal(proposal.proposal_id);
      updateCommand(rejected);
      const waiter = commandWaiters.current.get(proposal.proposal_id);
      if (waiter) { commandWaiters.current.delete(proposal.proposal_id); waiter(JSON.stringify({ proposal_id: rejected.proposal_id, status: "rejected", executed: false })); }
      else await recordCommandOutcome(rejected, "rejected");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not reject the command"); }
    finally { setBusyCommandIds((current) => { const next = new Set(current); next.delete(proposal.proposal_id); return next; }); }
  };
  const sendCommandInput = async (proposal: AICommandProposal, value: string) => { if (!proposal.process_id || !value) return; try { await window.entropy.inputAICommand(proposal.process_id, `${value}\n`); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not send command input"); } };
  const stopCommand = async (proposal: AICommandProposal) => { if (!proposal.process_id) return; try { await window.entropy.stopAICommand(proposal.process_id); } catch (reason) { setError(reason instanceof Error ? reason.message : "Could not stop command"); } };
  const pendingProposalCount = proposals.filter((proposal) => proposal.status === "pending").length;
  const focusProposalPanel = () => {
    document.getElementById("entropy-ai-change-review")?.focus({ preventScroll: true });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(); } };

  return <aside className="chat-pane" onDragOver={(event) => { if (Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault(); }} onDrop={onDropImages}>
    <header className="chat-header"><div><span className="chat-brand-icon"><Bot /></span><div><strong>Entropy AI</strong><small>Qwen coding assistant</small></div></div><button title="New chat" aria-label="New chat" disabled={loading} onClick={() => void newChat()}><MessageSquarePlus /></button></header>
    <nav className="chat-history" aria-label="Conversation history"><div className="chat-history-heading">RECENT CHATS</div>{listLoading ? <div className="chat-history-empty">Loading conversations…</div> : conversations.length ? conversations.map((conversation) => <div className={`chat-history-row ${conversation.id === conversationId ? "selected" : ""}`} key={conversation.id}><button className="chat-history-title" title={conversation.title} disabled={loading} onClick={() => void selectConversation(conversation.id)}>{conversation.title}</button><button title="Rename conversation" disabled={loading} onClick={() => void renameConversation(conversation)}><Pencil /></button><button title="Delete conversation" disabled={loading} onClick={() => void deleteConversation(conversation)}><Trash2 /></button></div>) : <div className="chat-history-empty">No saved conversations</div>}</nav>
    <div className="chat-messages" ref={scrollRef} aria-live="polite">
      {!messages.length && <div className="chat-empty"><span><Bot /></span><h2>How can I help?</h2><p>Ask a question to start a conversation.</p></div>}
      {messages.map((message, index) => <article key={message.id ?? index} className={`chat-message ${message.role}`}><div className="chat-avatar">{message.role === "assistant" ? <Bot /> : "You"}</div><div className="chat-bubble">{message.role === "assistant" ? <Markdown content={message.content} /> : <>{message.content && <p>{message.content}</p>}{Boolean(message.attachments?.length) && <div className="chat-image-grid">{message.attachments?.map((attachment) => <img key={attachment.id} src={attachment.url} alt={attachment.filename} title={`${attachment.filename} · ${(attachment.size / (1024 * 1024)).toFixed(2)} MB`} />)}</div>}</>}</div></article>)}
      {loading && <article className="chat-message assistant"><div className="chat-avatar"><Bot /></div><div className="chat-bubble chat-thinking"><LoaderCircle /> {toolActivity || "Entropy AI is thinking…"}</div></article>}
      {error && <div className="chat-error" role="alert">{error}</div>}
    </div>
    <WorkspaceChangeReview proposals={proposals} busyIds={busyProposalIds} locked={loading && approvalMode === "review"} onAccept={(proposal) => void acceptProposal(proposal)} onReject={(proposal) => void rejectProposal(proposal)} onAcceptAll={() => void acceptAll()} />
    <CommandReviewPanel proposals={commandProposals} busyIds={busyCommandIds} locked={loading && commandApprovalMode === "review"} onAccept={(proposal) => void acceptCommand(proposal)} onReject={(proposal) => void rejectCommand(proposal)} onStop={(proposal) => void stopCommand(proposal)} onInput={(proposal, value) => void sendCommandInput(proposal, value)} />
    <form className="chat-composer" onSubmit={(event) => void send(event)}>
      {pendingImages.length > 0 && <div className="chat-image-attachments" aria-label="Attached images">{pendingImages.map((image) => <div className="chat-image-attachment" key={image.id}><img src={image.url} alt={`Preview of ${image.file.name}`} /><span title={image.file.name}>{image.file.name}<small>{(image.file.size / (1024 * 1024)).toFixed(2)} MB</small></span><button type="button" onClick={() => removePendingImage(image.id)} aria-label={`Remove ${image.file.name}`} title="Remove image"><X /></button></div>)}</div>}
      <textarea ref={inputRef} value={prompt} onChange={(event) => setPrompt(event.target.value)} onPaste={onPasteImages} onKeyDown={onKeyDown} placeholder="Message Entropy AI…" rows={3} disabled={loading} aria-label="Message Entropy AI" />
      <div className="chat-composer-actions"><input ref={imageInputRef} className="chat-image-file-input" type="file" accept="image/png,image/jpeg,image/webp" multiple onChange={(event) => { if (event.target.files) void addImages(event.target.files); event.target.value = ""; }} /><button type="button" className="chat-attach-image" onClick={() => imageInputRef.current?.click()} disabled={loading} title="Attach images (PNG, JPG, WEBP)"><ImagePlus /></button><small>PNG · JPG · WEBP · up to {IMAGE_MAX_COUNT} images, {IMAGE_MAX_BYTES / (1024 * 1024)} MB each</small><button type="button" className="chat-pending-count" onClick={focusProposalPanel} aria-label={`${pendingProposalCount} pending AI file changes`}>{pendingProposalCount} pending {pendingProposalCount === 1 ? "change" : "changes"}</button><span>Enter to send · Shift+Enter for newline</span><button type="submit" disabled={(!prompt.trim() && !pendingImages.length) || loading} title="Send message"><Send /></button></div>
    </form>
  </aside>;
}

function isProposalResult(value: unknown): value is WorkspaceChangeProposal {
  if (!value || typeof value !== "object") return false;
  const proposal = value as Partial<WorkspaceChangeProposal>;
  return typeof proposal.proposal_id === "string" && typeof proposal.path === "string"
    && (proposal.change_type === "created" || proposal.change_type === "modified")
    && typeof proposal.proposed_content === "string" && typeof proposal.old_content === "string";
}
