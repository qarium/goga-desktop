import type { ScopeRef } from "../../shared/context";
import type { ProcessSource } from "../../shared/processes";
import {
  isProjectProfileName,
  isProjectWorkflowName,
  projectWorkflowAliasKey,
  type ProjectWorkflow,
} from "../../shared/project-documents";
import { t } from "../../shared/i18n";
import {
  documentScopeId,
  type DocumentSource,
  type SettingsDocuments,
} from "../settings-documents";
import type { YamlEditorMemory } from "../YamlEditor";

export type DocumentKind = "pipeline" | "workflow" | "profile";
export const kinds = ["pipeline", "workflow", "profile"] as const;
export const kindLabel = (kind: DocumentKind) =>
  t(`processesWorkspace.${kind}`);
export const localPath = (kind: DocumentKind, name: string) =>
  `.goga/${kind}s/${name}.yml`;
export const displayPath = (f: ProcessSource) =>
  f.origin === "home" && !f.path.startsWith("/") && !f.path.startsWith("~/")
    ? "~/" + f.path
    : f.path;
export const sourceId = (source: ProcessSource) =>
  JSON.stringify([source.origin, source.name, source.path]);
export const sourceOf = (
  scope: ScopeRef,
  kind: DocumentKind,
  name: string,
): Extract<DocumentSource, { scope: "project" }> => ({
  scope: "project",
  projectId: typeof scope === "string" ? scope : scope.projectId,
  ...(typeof scope === "string" ? {} : { context: scope }),
  target: { kind, name },
});
export function withDrafts(
  files: ProcessSource[],
  drafts: string[],
  kind: DocumentKind,
): ProcessSource[] {
  return [
    ...files,
    ...drafts
      .filter((n) => !files.some((f) => f.origin === "project" && f.name === n))
      .map((name) => ({
        kind,
        name,
        path: localPath(kind, name),
        editable: true,
        origin: "project" as const,
      })),
  ];
}
export const forCreation = (files: ProcessSource[]): ProjectWorkflow[] =>
  files
    .filter((f) => f.origin === "project")
    .map((f) => ({ name: f.name, path: f.path, editable: true }));
export function validateName(
  kind: DocumentKind,
  name: string,
  files: ProcessSource[],
): string | null {
  if (
    !(kind === "profile" ? isProjectProfileName : isProjectWorkflowName)(
      name,
    ) ||
    /\.ya?ml$/i.test(name)
  )
    return t("processesWorkspace.invalidName");
  if (
    files.some(
      (f) =>
        f.origin === "project" &&
        projectWorkflowAliasKey(f.name) === projectWorkflowAliasKey(name),
    )
  )
    return t("processesWorkspace.nameTaken");
  return null;
}
export function preferred(
  files: ProcessSource[],
  id: string | null | undefined,
  auto?: string,
): ProcessSource | undefined {
  if (id === null) return undefined;
  if (id) return files.find((f) => sourceId(f) === id);
  if (!auto) return undefined;
  return (
    files.find((f) => f.name === auto && f.origin === "project") ??
    files.find((f) => f.name === auto)
  );
}
export interface Selection {
  // undefined follows discovery; null means the user explicitly cleared the picker.
  pipeline?: string | null;
  workflow?: string | null;
  profile?: string | null;
  mode: "schema" | "yaml";
}
export interface ProcessesSession {
  selection: Selection;
  combinations: Map<
    string,
    Pick<Selection, "workflow" | "profile">
  >;
  editors: Map<string, YamlEditorMemory>;
  lastDocumentRequest?: string;
  lastYamlFocus?: { kind: DocumentKind; seq: number };
}
const sessions = new WeakMap<SettingsDocuments, Map<string, ProcessesSession>>();
export function workspaceSession(store: SettingsDocuments, scope: ScopeRef) {
  let byScope = sessions.get(store);
  if (!byScope) sessions.set(store, (byScope = new Map()));
  const key = documentScopeId(scope);
  let value = byScope.get(key);
  if (!value)
    byScope.set(
      key,
      (value = {
        selection: { mode: "schema" },
        combinations: new Map(),
        editors: new Map(),
      }),
    );
  return value;
}
