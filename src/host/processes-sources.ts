import { t } from "../shared/i18n";
import { parseDocument } from "yaml";
import {
  listProjectPipelines,
  listProjectWorkflows,
  listProjectProfiles,
  readProjectDocument,
} from "./project-documents";
import {
  isProjectWorkflowName,
  isProjectProfileName,
  type ProjectDocument,
} from "../shared/project-documents";
import type {
  ProcessCatalog,
  ProcessKind,
  ProcessOrigin,
  ProcessSource,
  ProcessSourceRequest,
} from "../shared/processes";
export interface ProcessWorkspaceRoots {
  root: string;
  home: string;
}
export function validateProcessSource(s: ProcessSourceRequest): void {
  if (
    !s ||
    !["pipeline", "workflow", "profile"].includes(s.kind) ||
    !["home", "project"].includes(s.origin) ||
    (s.kind === "workflow" && s.origin === "home") ||
    !(s.kind === "profile" ? isProjectProfileName : isProjectWorkflowName)(
      s.name,
    )
  )
    throw Error(t("processEngine.invalidSource"));
}
/** Authoritative roots are supplied by the scope resolver, never by the renderer. */
export function readProcessSource(
  ctx: ProcessWorkspaceRoots,
  s: ProcessSourceRequest,
): Promise<ProjectDocument> {
  validateProcessSource(s);
  return readProjectDocument(s.origin === "project" ? ctx.root : ctx.home, {
    kind: s.kind,
    name: s.name,
  });
}
export async function listProcessSources(
  ctx: ProcessWorkspaceRoots,
): Promise<ProcessCatalog> {
  const rows = async (
    kind: ProcessKind,
    origin: ProcessOrigin,
  ): Promise<ProcessSource[]> => {
    const list =
      kind === "pipeline"
        ? listProjectPipelines
        : kind === "workflow"
          ? listProjectWorkflows
          : listProjectProfiles;
    const docs = await list(origin === "home" ? ctx.home : ctx.root);
    const rows: ProcessSource[] = docs.map((doc) => ({
      kind,
      origin,
      name: doc.name,
      path: doc.path,
      editable: origin === "project" && doc.editable,
    }));
    // Search metadata only: read the YAML header, never render source or run
    // the CLI to populate a menu. Broken headers remain searchable by id/path.
    if (kind === "pipeline") {
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, rows.length) }, async () => {
          while (next < rows.length) {
            const row = rows[next++];
            try {
              const doc = await readProcessSource(ctx, row);
              const header = doc.text
                .replace(/^\uFEFF/, "")
                .split(/^---(?:[ \t]+#.*)?[ \t]*\r?$/m)
                .find((v) => v.trim());
              if (header) {
                const h = parseDocument(header, { logLevel: "silent" });
                const title = h.get("name");
                if (!h.errors.length && typeof title === "string")
                  row.title = title;
              }
            } catch {
              /* Inaccessible source must not hide the rest of the catalog. */
            }
          }
        }),
      );
    }
    return rows;
  };
  const [pp, hp, ww, pr, hr] = await Promise.all([
    rows("pipeline", "project"),
    rows("pipeline", "home"),
    rows("workflow", "project"),
    rows("profile", "project"),
    rows("profile", "home"),
  ]);
  return { pipelines: [...pp, ...hp], workflows: ww, profiles: [...pr, ...hr] };
}
