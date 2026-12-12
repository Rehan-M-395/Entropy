import type { LspDiagnostic } from "../types/electron";

export type DiagnosticFile = { path: string; diagnostics: LspDiagnostic[] };

let snapshot: DiagnosticFile[] = [];
const subscribers = new Set<() => void>();

export function getDiagnosticsSnapshot() {
  return snapshot;
}

export function subscribeDiagnostics(callback: () => void) {
  subscribers.add(callback);
  return () => subscribers.delete(callback);
}

export function updateDiagnostics(filePath: string, diagnostics: LspDiagnostic[]) {
  const next = snapshot.filter((item) => item.path !== filePath);
  if (diagnostics.length) next.push({ path: filePath, diagnostics });
  next.sort((a, b) => a.path.localeCompare(b.path));
  snapshot = next;
  for (const subscriber of subscribers) subscriber();
}

export function clearDiagnostics() {
  if (!snapshot.length) return;
  snapshot = [];
  for (const subscriber of subscribers) subscriber();
}
