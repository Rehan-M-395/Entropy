export type ChatMessage = { id: string; conversation_id: string; role: "user" | "assistant"; content: string; created_at: string };
export type Conversation = { id: string; title: string; created_at: string; updated_at: string };
export type ConversationDetail = Conversation & { messages: ChatMessage[] };
export type PendingToolCall = { id: string; function: { name: string; arguments: string }; validation_error?: string };
export type ToolTurn = { status: "tool_calls"; tool_calls: PendingToolCall[]; iteration: number } | { status: "complete"; content: string; assistant_message: ChatMessage };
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

export const chatApi = {
  list: () => request<Conversation[]>("/api/conversations"),
  create: () => request<Conversation>("/api/conversations", json({})),
  load: (id: string) => request<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}`),
  rename: (id: string, title: string) => request<Conversation>(`/api/conversations/${encodeURIComponent(id)}`, { ...json({ title }), method: "PATCH" }),
  delete: (id: string) => request<{ deleted: boolean }>(`/api/conversations/${encodeURIComponent(id)}`, { method: "DELETE" }),
  send: (conversationId: string, message: string, signal?: AbortSignal) => request<ToolTurn>("/api/chat", { ...json({ conversation_id: conversationId, message }), signal }),
  continue: (conversationId: string, results: Array<{ tool_call_id: string; content: string }>, iteration: number, signal?: AbortSignal) => request<ToolTurn>("/api/chat/continue", { ...json({ conversation_id: conversationId, results, iteration }), signal }),
};
