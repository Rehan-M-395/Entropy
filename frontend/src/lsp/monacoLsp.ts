import type { editor, languages, Uri } from "monaco-editor";
import { clearDiagnostics, updateDiagnostics } from "./diagnosticsStore";

type LspPosition = { line: number; character: number };
type LspRange = { start: LspPosition; end: LspPosition };
type LspLocation = { uri: string; range: LspRange };
type Model = editor.ITextModel;

const languageIds = ["javascript", "javascriptreact", "typescript", "typescriptreact", "python", "go"];
let disposeDiagnostics: (() => void) | undefined;
let providersRegistered = false;
let commandRegistered = false;
let handleServerError: (message: string) => void = () => {};
let activeRootPath = "";
const diagnosticCache = new Map<string, import("../types/electron").LspDiagnostic[]>();

function workspacePath(model: Model, rootPath: string) {
  const absolute = model.uri.path.replace(/\\/g, "/");
  const root = rootPath.replace(/\\/g, "/");
  const uriRoot = root.startsWith("/") ? root : `/${root}`;
  const normalizedRoot = uriRoot.replace(/\/$/, "");
  const lhs = absolute.toLowerCase();
  const rhs = normalizedRoot.toLowerCase();
  if (!lhs.startsWith(`${rhs}/`)) return "";
  return absolute.slice(normalizedRoot.length + 1).replace(/^\/+/, "");
}

function range(value: LspRange) {
  return { startLineNumber: value.start.line + 1, startColumn: value.start.character + 1, endLineNumber: value.end.line + 1, endColumn: value.end.character + 1 };
}

function request(model: Model, rootPath: string, method: string, params: Record<string, unknown>) {
  return window.entropy.languageServerRequest(workspacePath(model, rootPath), method, params);
}

function currentPosition(pos: { lineNumber: number; column: number }) {
  return { line: pos.lineNumber - 1, character: pos.column - 1 };
}

function asLocations(value: unknown): LspLocation[] {
  if (!value) return [];
  return Array.isArray(value) ? value as LspLocation[] : [value as LspLocation];
}

function completionKind(value: unknown, monaco: typeof import("monaco-editor")) {
  const kinds: languages.CompletionItemKind[] = [
    monaco.languages.CompletionItemKind.Text, monaco.languages.CompletionItemKind.Method,
    monaco.languages.CompletionItemKind.Function, monaco.languages.CompletionItemKind.Constructor,
    monaco.languages.CompletionItemKind.Field, monaco.languages.CompletionItemKind.Variable,
    monaco.languages.CompletionItemKind.Class, monaco.languages.CompletionItemKind.Interface,
    monaco.languages.CompletionItemKind.Module, monaco.languages.CompletionItemKind.Property,
    monaco.languages.CompletionItemKind.Unit, monaco.languages.CompletionItemKind.Value,
    monaco.languages.CompletionItemKind.Enum, monaco.languages.CompletionItemKind.Keyword,
    monaco.languages.CompletionItemKind.Snippet, monaco.languages.CompletionItemKind.Color,
    monaco.languages.CompletionItemKind.File, monaco.languages.CompletionItemKind.Reference,
    monaco.languages.CompletionItemKind.Folder, monaco.languages.CompletionItemKind.EnumMember,
    monaco.languages.CompletionItemKind.Constant, monaco.languages.CompletionItemKind.Struct,
    monaco.languages.CompletionItemKind.Event, monaco.languages.CompletionItemKind.Operator,
    monaco.languages.CompletionItemKind.TypeParameter,
  ];
  return typeof value === "number" ? kinds[value - 1] ?? monaco.languages.CompletionItemKind.Text : monaco.languages.CompletionItemKind.Text;
}

function uri(monaco: typeof import("monaco-editor"), value: string): Uri {
  return monaco.Uri.parse(value);
}

export function registerMonacoLsp(monaco: typeof import("monaco-editor"), rootPath: string, onServerError: (message: string) => void) {
  if (activeRootPath && activeRootPath !== rootPath) { diagnosticCache.clear(); clearDiagnostics(); }
  activeRootPath = rootPath;
  handleServerError = onServerError;
  const applyDiagnostics = (model: Model, diagnostics: import("../types/electron").LspDiagnostic[]) => {
    monaco.editor.setModelMarkers(model, "entropy-language-server", diagnostics.map((item) => ({
      ...range(item.range),
      message: item.message,
      severity: item.severity === 1 ? monaco.MarkerSeverity.Error : item.severity === 2 ? monaco.MarkerSeverity.Warning : item.severity === 3 ? monaco.MarkerSeverity.Info : monaco.MarkerSeverity.Hint,
      source: item.source,
      code: item.code === undefined ? undefined : String(item.code),
    })));
  };
  if (!disposeDiagnostics) {
    disposeDiagnostics = window.entropy.onLanguageDiagnostics(({ path, diagnostics }) => {
      const normalized = path.replace(/\\/g, "/");
      diagnosticCache.set(normalized, diagnostics);
      updateDiagnostics(normalized, diagnostics);
      const model = monaco.editor.getModels().find((item) => workspacePath(item, activeRootPath) === normalized);
      if (!model) return;
      applyDiagnostics(model, diagnostics);
    });
    window.entropy.onLanguageServerError((message) => handleServerError(message));
  }

  for (const model of monaco.editor.getModels()) {
    const diagnostics = diagnosticCache.get(workspacePath(model, activeRootPath));
    if (diagnostics) applyDiagnostics(model, diagnostics);
  }

  if (providersRegistered) return;
  providersRegistered = true;
  if (!commandRegistered) {
    const handler = ((...args: unknown[]) => {
      const filePath = args[1];
      const command = args[2] as { command?: string; arguments?: unknown[] } | undefined;
      if (typeof filePath !== "string" || !command?.command) return;
      void window.entropy.languageServerRequest(filePath, "workspace/executeCommand", { command: command.command, arguments: command.arguments ?? [] }).catch((reason: unknown) => handleServerError(reason instanceof Error ? reason.message : "Could not apply code action"));
    }) as Parameters<typeof monaco.editor.registerCommand>[1];
    monaco.editor.registerCommand("entropy.lsp.executeCodeAction", handler);
    commandRegistered = true;
  }
  for (const language of languageIds) {
    monaco.languages.registerCompletionItemProvider(language, {
      triggerCharacters: [".", "'", '"', "`", "/", "@", "<"],
      provideCompletionItems: async (model, pos) => {
        const result = await request(model, activeRootPath, "textDocument/completion", { position: currentPosition(pos), context: { triggerKind: 1 } }) as { items?: Array<Record<string, unknown>> } | Array<Record<string, unknown>> | null;
        const items = Array.isArray(result) ? result : result?.items ?? [];
        return { suggestions: items.map((item) => {
          const textEdit = item.textEdit as { range: LspRange; newText?: string } | undefined;
          const label = item.label as string;
          return {
          label,
          kind: completionKind(item.kind, monaco),
          detail: item.detail as string | undefined,
          documentation: typeof item.documentation === "string" ? item.documentation : item.documentation && typeof item.documentation === "object" ? { value: String((item.documentation as { value?: unknown }).value ?? "") } : undefined,
          insertText: (item.insertText as string | undefined) ?? textEdit?.newText ?? label,
          insertTextRules: item.insertTextFormat === 2 ? monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet : undefined,
          sortText: item.sortText as string | undefined,
          filterText: item.filterText as string | undefined,
          range: textEdit ? range(textEdit.range) : { startLineNumber: pos.lineNumber, endLineNumber: pos.lineNumber, startColumn: model.getWordUntilPosition(pos).startColumn, endColumn: pos.column },
          };
        }) };
      },
    });

    monaco.languages.registerHoverProvider(language, { provideHover: async (model, pos) => {
      const result = await request(model, activeRootPath, "textDocument/hover", { position: currentPosition(pos) }) as { contents?: Array<{ value?: string } | string>; range?: LspRange } | null;
      if (!result?.contents?.length) return null;
      return { contents: result.contents.map((item) => typeof item === "string" ? { value: item } : { value: item.value ?? "" }), range: result.range ? range(result.range) : undefined };
    } });

    monaco.languages.registerSignatureHelpProvider(language, {
      signatureHelpTriggerCharacters: ["(", ","],
      signatureHelpRetriggerCharacters: [","] ,
      provideSignatureHelp: async (model, pos) => {
        const result = await request(model, activeRootPath, "textDocument/signatureHelp", { position: currentPosition(pos), context: { triggerKind: 1, isRetrigger: false } }) as { signatures?: Array<{ label: string; documentation?: string | { value: string }; parameters?: Array<{ label: string | [number, number]; documentation?: string | { value: string } }> }>; activeSignature?: number; activeParameter?: number } | null;
        if (!result?.signatures) return null;
        return { value: { signatures: result.signatures.map((signature) => ({ label: signature.label, documentation: typeof signature.documentation === "string" ? signature.documentation : signature.documentation?.value, parameters: signature.parameters?.map((parameter) => ({ label: parameter.label, documentation: typeof parameter.documentation === "string" ? parameter.documentation : parameter.documentation?.value })) ?? [] })), activeSignature: result.activeSignature ?? 0, activeParameter: result.activeParameter ?? 0 }, dispose: () => {} };
      },
    });

    monaco.languages.registerDefinitionProvider(language, { provideDefinition: async (model, pos) => asLocations(await request(model, activeRootPath, "textDocument/definition", { position: currentPosition(pos) })).map((item) => ({ uri: uri(monaco, item.uri), range: range(item.range) })) });
    monaco.languages.registerReferenceProvider(language, { provideReferences: async (model, pos, context) => asLocations(await request(model, activeRootPath, "textDocument/references", { position: currentPosition(pos), context: { includeDeclaration: context.includeDeclaration } })).map((item) => ({ uri: uri(monaco, item.uri), range: range(item.range) })) });
    monaco.languages.registerRenameProvider(language, {
      provideRenameEdits: async (model, pos, newName) => {
        const result = await request(model, activeRootPath, "textDocument/rename", { position: currentPosition(pos), newName }) as { changes?: Record<string, Array<{ range: LspRange; newText: string }>>; documentChanges?: Array<{ textDocument?: { uri: string }; edits: Array<{ range: LspRange; newText: string }> }> } | null;
        const edits: languages.IWorkspaceTextEdit[] = [];
        for (const [target, changes] of Object.entries(result?.changes ?? {})) for (const edit of changes) edits.push({ resource: uri(monaco, target), textEdit: { range: range(edit.range), text: edit.newText }, versionId: undefined });
        for (const change of result?.documentChanges ?? []) if (change.textDocument) for (const edit of change.edits) edits.push({ resource: uri(monaco, change.textDocument.uri), textEdit: { range: range(edit.range), text: edit.newText }, versionId: undefined });
        return { edits };
      },
    });
    monaco.languages.registerDocumentSymbolProvider(language, { provideDocumentSymbols: async (model) => {
      const result = await request(model, activeRootPath, "textDocument/documentSymbol", {}) as Array<Record<string, unknown>> | null;
      const flatten = (items: Array<Record<string, unknown>>): languages.DocumentSymbol[] => items.map((item) => ({
        name: String(item.name), detail: String(item.detail ?? ""), kind: Math.max(0, Number(item.kind) - 1) as languages.SymbolKind, tags: [],
        range: range((item.range ?? (item.location as LspLocation)?.range) as LspRange),
        selectionRange: range((item.selectionRange ?? (item.location as LspLocation)?.range) as LspRange),
        children: flatten((item.children as Array<Record<string, unknown>> | undefined) ?? []),
      }));
      return result ? flatten(result) : [];
    } });
    monaco.languages.registerCodeActionProvider(language, {
      provideCodeActions: async (model, selectedRange, context, token) => {
        const result = await request(model, activeRootPath, "textDocument/codeAction", { range: { start: { line: selectedRange.startLineNumber - 1, character: selectedRange.startColumn - 1 }, end: { line: selectedRange.endLineNumber - 1, character: selectedRange.endColumn - 1 } }, context: { diagnostics: context.markers.map((marker) => ({ range: { start: { line: marker.startLineNumber - 1, character: marker.startColumn - 1 }, end: { line: marker.endLineNumber - 1, character: marker.endColumn - 1 } }, message: marker.message, severity: marker.severity })) } }) as Array<{ title: string; kind?: string; edit?: { changes?: Record<string, Array<{ range: LspRange; newText: string }>> }; command?: { title: string; command: string; arguments?: unknown[] } }> | null;
        const allowedCommand = model.getLanguageId() !== "python" && model.getLanguageId() !== "go";
        const actions = (result ?? []).filter((item) => item.edit || (allowedCommand && item.command)).map((item) => ({
          title: item.title,
          kind: item.kind,
          edit: item.edit ? { edits: Object.entries(item.edit.changes ?? {}).flatMap(([target, changes]) => changes.map((edit) => ({ resource: uri(monaco, target), textEdit: { range: range(edit.range), text: edit.newText }, versionId: undefined }))) } : undefined,
          command: allowedCommand && item.command ? { id: "entropy.lsp.executeCodeAction", title: item.command.title, arguments: [workspacePath(model, activeRootPath), item.command] } : undefined,
        }));
        return { actions: token.isCancellationRequested ? [] : actions, dispose: () => {} };
      },
    });
  }
}
