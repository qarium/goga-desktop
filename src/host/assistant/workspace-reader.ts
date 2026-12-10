import { z } from "zod";
import path from "node:path";
import { isAssistantWorkspaceToolArgument, type AssistantWorkspaceReadFailure, type AssistantWorkspaceToolName } from "../../shared/assistant";
import { isAssistantWorkspaceLocatorPath } from "../../shared/assistant-workspace-path";
import { t } from "../../shared/i18n";
import {
  listOverviewDirectory,
  readOverviewFile,
} from "../project-overview-files";
import { withReadScope } from "../read-scope";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";
import type { AssistantWorkingDirectory } from "./domain";
import type { ToolInvocation } from "./tool-server";

const deny = () => Error(t("assistantHost.changed"));
const maxReadLines = 200;
const readFailures = {
  invalid_input: "Use the exact workspace-relative file path in {path}; omit optional arguments for the first page. Follow nextLine with startLine for further pages.",
  not_found: "The file was not found in the current workspace. Check the active project or topic and the exact relative path.",
  protected_content: "Desktop cannot safely share the file's contents with the model. Do not ask the user to paste the file or attempt another tool to bypass this.",
  unavailable: "Desktop could not read the file safely in the current workspace. Explain the limitation without asking the user to paste the file.",
} as const;
class AssistantWorkspaceReadError extends Error {
  constructor(readonly reason: AssistantWorkspaceReadFailure) {
    super(t("assistantHost.changed"));
    this.name = "AssistantWorkspaceReadError";
  }
}
export function workspaceReadFailure(error: unknown): AssistantWorkspaceReadFailure {
  if (error instanceof AssistantWorkspaceReadError) return error.reason;
  if (error instanceof z.ZodError) return "invalid_input";
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "not_found";
  return "unavailable";
}
export function workspaceReadErrorResult(error: unknown) {
  const code = workspaceReadFailure(error);
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ code, message: readFailures[code] }) }],
  };
}
export const invalidWorkspaceRead = () => new AssistantWorkspaceReadError("invalid_input");
export function isAssistantWorkspacePath(value: string, allowRoot = false) {
  return isAssistantWorkspaceLocatorPath(value, allowRoot);
}

/** Do not copy secrets or private paths from native tool arguments into chat
 * metadata. Omitting an argument does not alter the original tool call. */
export function safeWorkspaceToolArgument(name: AssistantWorkspaceToolName, value: unknown, secrets: readonly string[] = []) {
  if (!isAssistantWorkspaceToolArgument(name, value)) return;
  const variants = [value, value.normalize("NFKC")];
  if (variants.some(text => hasAssistantSecret(text, secrets) ||
    hasAssistantSecret(text, secrets.map(secret => secret.normalize("NFKC"))))) return;
  return value;
}
/** Receipt only, not a path to execute. Preserve an observed external file name
 * without persisting its parent directories or treating it as a project path. */
export function nativeReadActivityArgument(root:string, value:unknown, secrets:readonly string[] = []) {
  if (typeof value!=="string" || !value || value.length>4096 ||
      /[\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u.test(value) ||
      /^[a-z][a-z0-9+.-]*:/i.test(value) || path.normalize(value)!==value ||
      value.split("/").some(part=>part===".." || part.normalize("NFKC").toLowerCase()===".git")) return;
  const relative=path.isAbsolute(value) ? path.relative(root,value) : value;
  const external=relative===".." || relative.startsWith("../");
  return safeWorkspaceToolArgument("read",external ? "…/"+path.basename(value) : relative || ".",secrets);
}
const directory = z
  .string()
  .transform((p) => (p === "." ? "" : p))
  .refine((p) => isAssistantWorkspacePath(p, true))
  .default("");
const pattern = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (p) =>
      !/[\\\x00-\x1f\x7f-\x9f:\[\]{}()]/.test(p) &&
      p
        .split("/")
        .every((segment) => !!segment && segment !== "." && segment !== ".."),
  );
const schemas = {
  workspace_list: z
    .object({
      path: directory,
      offset: z.number().int().min(0).max(2048).default(0),
    })
    .strict(),
  workspace_find: z.object({ path: directory, pattern }).strict(),
  workspace_search: z
    .object({
      path: directory,
      query: z
        .string()
        .min(1)
        .max(128)
        .refine((p) => p.trim().length > 0 && !/[\x00-\x1f\x7f-\x9f]/.test(p)),
    })
    .strict(),
  workspace_read: z
    .object({
      path: z.string().refine((p) => isAssistantWorkspacePath(p)),
      startLine: z
        .number()
        .int()
        .min(1)
        .max(1024 * 1024 + 1)
        .default(1),
      lineCount: z.number().int().min(1).transform((count) => Math.min(count, maxReadLines)).default(maxReadLines),
    })
    .strict(),
};
type WorkspaceName = keyof typeof schemas;
export type WorkspaceReadRequest = {
  [Name in WorkspaceName]: { name: Name } & z.output<(typeof schemas)[Name]>;
}[WorkspaceName];
export function isWorkspaceTool(name: string): name is WorkspaceName {
  return Object.hasOwn(schemas, name);
}
export function workspaceRequest(
  name: WorkspaceName,
  input: unknown,
): WorkspaceReadRequest {
  switch (name) {
    case "workspace_list":
      return { name, ...schemas[name].parse(input) };
    case "workspace_find":
      return { name, ...schemas[name].parse(input) };
    case "workspace_search":
      return { name, ...schemas[name].parse(input) };
    case "workspace_read": {
      const parsed = schemas[name].safeParse(input);
      if (!parsed.success) throw invalidWorkspaceRead();
      return { name, ...parsed.data };
    }
  }
}
const dirProperty = {
  type: "string",
  description:
    "Workspace-relative directory; omit or use . for the workspace root.",
};
const fileProperty = {
  type: "string",
  description: "Workspace-relative file path returned by list, find or search.",
};
function input(properties: object, required: string[] = []) {
  return { type: "object", properties, required, additionalProperties: false };
}
export const workspaceTools: ToolInvocation["list"] = [
  {
    name: "workspace_list",
    description:
      "List one directory in the current workspace, read-only. Follow nextOffset to continue.",
    inputSchema: input({
      path: dirProperty,
      offset: { type: "integer", minimum: 0, maximum: 2048 },
    }),
  },
  {
    name: "workspace_find",
    description:
      "Find file names in the current workspace by glob (*, ?, **). Use a narrower directory for truncated results.",
    inputSchema: input(
      { path: dirProperty, pattern: { type: "string", maxLength: 128 } },
      ["pattern"],
    ),
  },
  {
    name: "workspace_search",
    description:
      "Search current on-disk source for literal text without regard to case. Returns bounded line excerpts. An incomplete search does not prove absence.",
    inputSchema: input(
      { path: dirProperty, query: { type: "string", maxLength: 128 } },
      ["query"],
    ),
  },
  {
    name: "workspace_read",
    description:
      "Read live on-disk text in this workspace, not open unsaved editors. Start with only path; excerpts may be redacted. Continue using nextLine as startLine.",
    inputSchema: input(
      {
        path: fileProperty,
        startLine: { type: "integer", minimum: 1, maximum: 1024 * 1024 + 1 },
        lineCount: { type: "integer", minimum: 1, description: "Optional requested number of lines; at most 200 lines per page." },
      },
      ["path"],
    ),
  },
];

const maxEntriesPerPage = 80;
const maxWalkEntries = 1600;
const maxWalkDirectories = 96;
const maxWalkDepth = 16;
const maxTextFiles = 96;
const maxTextBytes = 8 * 1024 * 1024;
const maxMatches = 50;
const maxLineChars = 350;
const maxReadLineChars = 4000;
const maxReadChars = 16_000;
// Only single-segment * / ? plus complete ** segments are supported. Avoid
// compiling user-controlled regexes or running a shell for filename lookup.
function matchSegment(name: string, glob: string) {
  let cursor = 0;
  let token = 0;
  let star = -1;
  let tried = 0;
  while (cursor < name.length) {
    if (glob[token] === "*") {
      star = token++;
      tried = cursor;
    } else if (glob[token] === "?" || glob[token] === name[cursor]) {
      cursor++;
      token++;
    } else if (star >= 0) {
      token = star + 1;
      cursor = ++tried;
    } else return false;
  }
  while (glob[token] === "*") token++;
  return token === glob.length;
}
function matchGlob(file: string, base: string, glob: string) {
  const parts = file.slice(base ? base.length + 1 : 0).split("/");
  if (!glob.includes("/")) return matchSegment(parts.at(-1)!, glob);
  let reachable = new Uint8Array(parts.length + 1);
  reachable[0] = 1;
  for (const token of glob.split("/")) {
    const next = new Uint8Array(parts.length + 1);
    if (token === "**") {
      next[0] = reachable[0];
      for (let i = 1; i <= parts.length; i++)
        next[i] = reachable[i] || next[i - 1];
    } else {
      for (let i = 0; i < parts.length; i++)
        if (reachable[i] && matchSegment(parts[i], token)) next[i + 1] = 1;
    }
    reachable = next;
  }
  return reachable[parts.length] === 1;
}

/** Apply the same policy before any selection of a workspace or Git version. */
export function maskAssistantWorkspaceText(file: string, text: string, secrets: readonly string[] = []) {
  if (!isAssistantWorkspacePath(file) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\uFFFD]/.test(text))
    throw deny();
  // Handle multiline values before slicing or searching. Preserve source line
  // numbers but do not expose a partial secret from a later page of a file.
  const safe = maskAssistantSecrets(text, secrets, true);
  const lines = safe.split(/\r\n|\r|\n/);
  if (lines.at(-1) === "") lines.pop();
  return { lines, bytes: Buffer.byteLength(text), redacted: safe !== text };
}
/** Conflict edits must never write a placeholder in place of an actual secret. */
export function assertAssistantUnredactedText(file: string, text: string, secrets: readonly string[] = []) {
  if (maskAssistantWorkspaceText(file, text, secrets).redacted) throw deny();
}

async function safeText(
  root: AssistantWorkingDirectory,
  file: string,
  signal: AbortSignal,
  secrets: readonly string[],
) {
  signal.throwIfAborted();
  const document = await readOverviewFile(root.path, file, root).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT")
      throw new AssistantWorkspaceReadError("not_found");
    throw error;
  });
  signal.throwIfAborted();
  if (!document.exists) throw new AssistantWorkspaceReadError("not_found");
  try {
    return maskAssistantWorkspaceText(file, document.text, secrets);
  } catch {
    // Do not forward diagnostics from the policy check or expose any of the
    // source, including the reason a particular line could not be redacted.
    throw new AssistantWorkspaceReadError("protected_content");
  }
}
async function directoryEntries(
  root: AssistantWorkingDirectory,
  relative: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const listing = await listOverviewDirectory(root.path, relative, root);
  signal.throwIfAborted();
  return {
    entries: listing.entries.flatMap((entry) =>
      entry.kind !== "unsupported" && isAssistantWorkspacePath(entry.path)
        ? [{ path: entry.path, kind: entry.kind }]
        : [],
    ),
    truncated: listing.truncated,
  };
}

async function collect(
  root: AssistantWorkingDirectory,
  relative: string,
  signal: AbortSignal,
  onFile: (file: string) => Promise<boolean>,
) {
  const queue = [{ path: relative, depth: 0 }];
  let seen = 0;
  let scanned = 0;
  let truncated = false;
  for (const entry of queue) {
    signal.throwIfAborted();
    if (++scanned > maxWalkDirectories) return true;
    let listing;
    try {
      listing = await directoryEntries(root, entry.path, signal);
    } catch (e) {
      if (signal.aborted || entry.depth === 0) throw e;
      truncated = true;
      continue;
    }
    truncated ||= listing.truncated;
    for (const item of listing.entries) {
      if (++seen > maxWalkEntries) return true;
      if (item.kind === "directory") {
        if (entry.depth < maxWalkDepth)
          queue.push({ path: item.path, depth: entry.depth + 1 });
        else truncated = true;
      } else if (!(await onFile(item.path))) return true;
    }
  }
  return truncated;
}

export function readAssistantWorkspace(
  root: AssistantWorkingDirectory,
  request: WorkspaceReadRequest,
  authority: AbortSignal,
  secrets: readonly string[] = [],
) {
  const signal = AbortSignal.any([authority, AbortSignal.timeout(8000)]);
  return withReadScope(signal, async () => {
    signal.throwIfAborted();
    // The broker parses all inputs; retain the path boundary when reused by a
    // different host caller.
    if (!isAssistantWorkspacePath(request.path, request.name !== "workspace_read") || hasAssistantSecret(request.path, secrets))
      throw deny();
    if (request.name === "workspace_list") {
      const listing = await directoryEntries(root, request.path, signal);
      const entries = listing.entries.filter(entry => !hasAssistantSecret(entry.path, secrets));
      const end = request.offset + maxEntriesPerPage;
      return {
        path: request.path,
        entries: entries.slice(request.offset, end),
        truncated: listing.truncated || entries.length > end,
        ...(entries.length > end ? { nextOffset: end } : {}),
      };
    }
    if (request.name === "workspace_read") {
      const file = await safeText(root, request.path, signal, secrets);
      const lines: string[] = [];
      let index = request.startLine - 1;
      let length = 0;
      let clipped = false;
      for (
        ;
        index < file.lines.length && lines.length < Math.min(request.lineCount, maxReadLines);
        index++
      ) {
        const line = file.lines[index].slice(0, maxReadLineChars);
        if (length + line.length + 1 > maxReadChars) break;
        clipped ||= line.length !== file.lines[index].length;
        lines.push(line);
        length += line.length + 1;
      }
      const more = index < file.lines.length;
      return {
        path: request.path,
        startLine: request.startLine,
        endLine: request.startLine + lines.length - 1,
        text: lines.join("\n"),
        redacted: file.redacted,
        truncated: clipped || more,
        ...(more ? { nextLine: index + 1 } : {}),
      };
    }
    if (request.name === "workspace_find") {
      const glob = pattern.parse(request.pattern);
      const paths: string[] = [];
      const truncated = await collect(
        root,
        request.path,
        signal,
        async (file) => {
          if (hasAssistantSecret(file, secrets) || !matchGlob(file, request.path, glob)) return true;
          paths.push(file);
          return paths.length < maxMatches;
        },
      );
      return { paths, truncated };
    }
    const needle = request.query.toLowerCase();
    const matches: { path: string; line: number; text: string }[] = [];
    let read = 0;
    let bytes = 0;
    let skippedFiles = 0;
    const truncated = await collect(
      root,
      request.path,
      signal,
      async (file) => {
        if (hasAssistantSecret(file, secrets)) return true;
        if (++read > maxTextFiles || bytes >= maxTextBytes) return false;
        let contents;
        try {
          contents = await safeText(root, file, signal, secrets);
        } catch (e) {
          if (signal.aborted) throw e;
          skippedFiles++;
          return true;
        }
        bytes += contents.bytes;
        if (bytes > maxTextBytes) return false;
        for (const [index, text] of contents.lines.entries()) {
          if (text === "[redacted]") continue;
          const hit = text.toLowerCase().indexOf(needle);
          if (hit < 0) continue;
          const start = Math.max(0, hit - 80);
          matches.push({
            path: file,
            line: index + 1,
            text: text.slice(start, start + maxLineChars),
          });
          if (matches.length >= maxMatches) return false;
        }
        return true;
      },
    );
    return { matches, truncated: truncated || skippedFiles > 0, skippedFiles };
  });
}
