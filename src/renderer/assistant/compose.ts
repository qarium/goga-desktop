import { processCatalogs } from "../../shared/assistant-process-catalogs";
import { assistantGitContextSchema, isAssistantGitContext, type AssistantGitContextItem } from "../../shared/assistant-git-context";
import { assistantHomePath } from "../../shared/assistant-evidence-redaction";
import type { ScopeRef } from "../../shared/context";
import type { AssistantNativeContextItem, AssistantTerminalOutput } from "../../shared/assistant";
import { isAssistantWorkspaceLocatorPath } from "../../shared/assistant-workspace-path";
export type Evidence = { title: string; text: string; kind?: string };
type NativeLocator = Extract<AssistantNativeContextItem, { kind: "pipeline-catalog" | "pipeline-file" | "workspace-file" }>;
export const PIPELINE_PATH_KIND = "pipeline.path";
/** Renderer-only guidance; never part of the prompt or saved evidence. */
export type PipelineHint = "catalog" | "processes" | { filename: string };
export interface AssistantSource extends Evidence {
  draftRef?: import("../../shared/assistant").AssistantDraftRef;
  nativeSource?: NativeLocator;
  processCatalogs?: true;
  gitContext?: AssistantGitContextItem;
  validateGitContext?: () => Promise<void>;
  terminalOutput?: AssistantTerminalOutput;
  id?: string;
  intent?: string;
  fragments?: Evidence[];
  /** A user selected these ranges; the legacy whole-file fallback is not stock evidence. */
  shareFragments?: true;
  suggestion?: string;
  applyDraft?: (text: string, name?: string) => boolean | Promise<boolean>;
  lookup?: (question: string) => Promise<Evidence[]>;
  reveal?: (id: string) => boolean;
  reviewPlan?: (ops: unknown) => boolean;
  alternative?: { title: string; select: () => AssistantSource };
  choices?: { title: string; select: () => AssistantSource }[];
  returnToSource?: () => void;
  diagnosis?: { ref:string; question:string };
}
export interface CaptureOptions {
  pipelineHint?: PipelineHint;
  owner: ScopeRef | null;
  intent: string;
  label: string;
  prepare: (state: {
    hasFragments: boolean;
    stockContext?: boolean;
  }) => AssistantSource | null | Promise<AssistantSource | null>;
  disabled?: boolean;
  className?: string;
  onPrepared?: () => void | Promise<void>;
  /** Explicit Diagnose error action, not a side effect of attaching a source. */
  diagnosis?: { ref: string; question: string };
}
export const scopeKey = (owner: ScopeRef | null) =>
  JSON.stringify(
    owner === null
      ? ["general"]
      : typeof owner === "string"
        ? ["primary", owner]
        : [
            "topic",
            owner.projectId,
            owner.contextId,
            owner.year,
            owner.topic,
            owner.branch,
          ],
  );
export function cleanEvidence(value: string) {
  return value
    .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g, "")
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/gi,
      "[redacted]",
    )
    .replace(/(\bhttps?:\/\/)[^/\s?#]+@/gi, "$1[redacted]@")
    .replace(/(\bhttps?:\/\/[^\s?#]*)(?:[?#][^\s]*)/gi, "$1")
    .replace(
      /(\b(?:[\w.-]*(?:api[_-]?key|access[_-]?key|secret|token|pass(?:word|wd)?|credential)[\w.-]*|authorization|proxy-authorization|cookie|set-cookie)\s*["']?\s*[:=]\s*)[^\n\r]*/gi,
      "$1[redacted]",
    )
    .replace(/\bBearer\s+[^\s"',]+/gi, "Bearer [redacted]")
    .replace(
      /\b(?:gh[pousr]_[\w-]{16,}|sk-[\w-]{16,}|eyJ[\w-]{8,}\.[\w-]+\.[\w-]+)\b/g,
      "[redacted]",
    )
    .replace(assistantHomePath, "~")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}
export const asEvidence = (a: Evidence) => ({
  title: cleanEvidence(a.title),
  text: cleanEvidence(a.text),
  kind: a.kind ?? "context",
});
export function addFragments(prev: Evidence[], more: Evidence[]) {
  const all = [...prev];
  for (const f of more)
    if (
      !all.some(
        (x) => x.title === f.title && x.text === f.text && x.kind === f.kind,
      )
    )
      all.push(f);
  if (all.length > 12 || all.reduce((n, x) => n + x.text.length, 0) > 16000)
    throw Error("fragment-limit");
  return all;
}

export function nativeContextItemKey(item: AssistantNativeContextItem): string {
  if (isAssistantGitContext(item)) return "git-changes";
  if (item.kind === "terminal-output") return item.kind;
  if (item.kind === "fragment") return JSON.stringify(["fragment", item.title, item.text]);
  if (!("path" in item)) return item.kind;
  return JSON.stringify(["file", item.path.normalize("NFC")]);
}

/** Retain other attachments and upgrade a legacy catalog in place. Send
 * folder paths only; the host resolves related skills from its own registry. */
export function withProcessCatalogs(previous: readonly Evidence[]) {
  const rows: Evidence[] = [];
  const found = new Set<string>();
  for (const item of previous) {
    const catalog = processCatalogs.find(row => row.kind === item.kind ||
      (row.path === item.title && row.path === item.text && row.kind === item.kind + "-catalog"));
    if (!catalog) rows.push(item);
    else if (!found.has(catalog.kind)) {
      found.add(catalog.kind);
      rows.push({kind: catalog.kind, title: catalog.path, text: catalog.path});
    }
  }
  for (const {kind, path} of processCatalogs) {
    if (!found.has(kind)) rows.push({kind, title: path, text: path});
  }
  return rows;
}

export function explicitNativeContext(source: AssistantSource): AssistantNativeContextItem[] {
  const items: AssistantNativeContextItem[] = source.nativeSource ? [{ ...source.nativeSource }] : [];
  if (source.processCatalogs) items.push(...processCatalogs.map(({ kind }) => ({kind})));
  if (source.terminalOutput) items.push({ ...source.terminalOutput });
  if (source.gitContext) items.push(assistantGitContextSchema.parse(source.gitContext));
  if (source.shareFragments) {
    for (const fragment of source.fragments ?? []) {
      const { title, text } = asEvidence(fragment);
      if (text.trim()) items.push({ kind: "fragment", title, text });
    }
  }
  return items;
}

export function checkNativeContextLocators(items: readonly AssistantNativeContextItem[]) {
  if (items.some(item => "path" in item &&
    (!isAssistantWorkspaceLocatorPath(item.path) || cleanEvidence(item.path) !== item.path)))
    throw Error("context-path");
  return items;
}

const utf8 = new TextEncoder();
export function mergeNativeContext(
  previous: readonly AssistantNativeContextItem[], additions: readonly AssistantNativeContextItem[],
): readonly AssistantNativeContextItem[] {
  if (!additions.length) return previous;
  const distinct = new Map(previous.map(item => [nativeContextItemKey(item), item]));
  for (const item of additions) {
    const key = nativeContextItemKey(item), old = distinct.get(key);
    if (!old || item.kind === "terminal-output" || isAssistantGitContext(item) ||
      (old.kind === "workspace-file" && item.kind === "pipeline-file")) distinct.set(key, item);
  }
  const items = [...distinct.values()];
  const snippets = items.filter(item => item.kind === "fragment" || item.kind === "terminal-output");
  if (items.length > 16 || snippets.length > 12 ||
      snippets.some(item => !item.title.trim() || utf8.encode(item.title).length > 512) ||
      snippets.reduce((size, item) => size +
        utf8.encode(item.kind === "fragment" ? item.text : item.output).length +
        (item.kind === "terminal-output" ? utf8.encode(item.command ?? "").length : 0), 0) > 16_000)
    throw Error("fragment-limit");
  return items;
}
