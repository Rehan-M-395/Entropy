export type ChatAttachment = { id: string; filename: string; media_type: string; size: number; url: string };
export type ChatMessage = { id: string; conversation_id: string; role: "user" | "assistant"; content: string; created_at: string; attachments?: ChatAttachment[] };
export type Conversation = { id: string; title: string; created_at: string; updated_at: string; project_id: string | null };
export type ConversationDetail = Conversation & { messages: ChatMessage[] };
export type PendingToolCall = { id: string; function: { name: string; arguments: string }; validation_error?: string };
export type ToolTurn = ({ status: "tool_calls"; tool_calls: PendingToolCall[]; iteration: number } | { status: "complete"; content: string; assistant_message: ChatMessage }) & { user_attachments?: ChatAttachment[] };
const API_BASE = (import.meta.env.VITE_ENTROPY_API_URL || "http://localhost:8001").replace(/\/$/, "");

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let response: Response;
  try { response = await fetch(`${API_BASE}${path}`, init); }
  catch { throw new Error("Could not connect to Entropy AI. Check that the backend is running and VITE_ENTROPY_API_URL is correct."); }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.detail || `Request failed (${response.status})`);
  return payload as T;
}
const json = (value: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
const projectQuery = (projectId: string | null) => projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
const resolveAttachment = (attachment: ChatAttachment): ChatAttachment => ({ ...attachment, url: new URL(attachment.url, `${API_BASE}/`).toString() });

export const chatApi = {
  list: (projectId: string | null) => request<Conversation[]>(`/api/conversations${projectQuery(projectId)}`),
  create: (projectId: string | null) => request<Conversation>("/api/conversations", json({ project_id: projectId })),
  load: async (id: string, projectId: string | null) => {
    const detail = await request<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}${projectQuery(projectId)}`);
    return { ...detail, messages: detail.messages.map((message) => ({ ...message, attachments: message.attachments?.map(resolveAttachment) })) };
  },
  rename: (id: string, title: string, projectId: string | null) => request<Conversation>(`/api/conversations/${encodeURIComponent(id)}${projectQuery(projectId)}`, { ...json({ title }), method: "PATCH" }),
  delete: (id: string, projectId: string | null) => request<{ deleted: boolean }>(`/api/conversations/${encodeURIComponent(id)}${projectQuery(projectId)}`, { method: "DELETE" }),
  send: async (conversationId: string, message: string, projectId: string | null, signal?: AbortSignal, attachments: Array<{ filename: string; media_type: string; data: string }> = []) => {
    const turn = await request<ToolTurn>("/api/chat", { ...json({ conversation_id: conversationId, message, attachments, project_id: projectId }), signal });
    return turn.user_attachments ? { ...turn, user_attachments: turn.user_attachments.map(resolveAttachment) } : turn;
  },
  continue: (conversationId: string, results: Array<{ tool_call_id: string; content: string }>, iteration: number, projectId: string | null, signal?: AbortSignal) => request<ToolTurn>("/api/chat/continue", { ...json({ conversation_id: conversationId, results, iteration, project_id: projectId }), signal }),
  proposalOutcome: (conversationId: string, proposalId: string, path: string, status: "accepted" | "rejected" | "conflict" | "failed", projectId: string | null) => request<{ assistant_message: ChatMessage }>("/api/chat/proposal-outcome", json({ conversation_id: conversationId, proposal_id: proposalId, path, status, project_id: projectId })),
  commandOutcome: (conversationId: string, proposalId: string, workingDirectory: string, status: string, projectId: string | null, exitCode?: number | null, processId?: string) => request<{ assistant_message: ChatMessage }>("/api/chat/command-outcome", json({ conversation_id: conversationId, proposal_id: proposalId, working_directory: workingDirectory, status, project_id: projectId, exit_code: exitCode, process_id: processId })),
};
