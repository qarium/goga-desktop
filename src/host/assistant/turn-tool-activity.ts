import { z } from "zod";
import { gitFilePathSchema } from "../../shared/git-workspace";
import { assistantWebUrl, displayableWebText } from "./assistant-web-scope";
import {
  CLAUDE_FILE_ACTIVITY_REASONS,
  isAssistantActivitySkillId,
  isAssistantPipelineCreateFailure,
  isAssistantSkillId,
  type AssistantToolActivity,
} from "../../shared/assistant";
import { pipelineInfoResultSchema } from "./pipeline-info-result";
import { isAssistantWorkspacePath, safeWorkspaceToolArgument, workspaceReadFailure } from "./workspace-reader";
import { assistantToolCallLimit } from "./work-budget";
import {
  createProjectPipelineToolName,
  isCreatedProjectPipelinePath,
} from "./workspace-create-pipeline";

import { fileCreateOperation, isCreatedWorkspacePath } from "./workspace-create";

const readNames = [
  "workspace_list",
  "workspace_find",
  "workspace_search",
  "workspace_read",
  "git_status",
  "git_diff",
  "git_conflict",
] as const;

const readToolNames = new Set<string>(readNames);
export function workspaceActivityArgument(name: string, args: unknown, secrets: readonly string[]) {
  if (!readToolNames.has(name) || !args || typeof args !== "object" || Array.isArray(args)) return;
  const fields = args as Record<string, unknown>;
  const kind = name === "workspace_find" ? "glob" : name === "workspace_search" ? "grep" : "read";
  const path = fields.path;
  if (name === "git_status") return Object.keys(fields).length === 0 ? "." : undefined;
  const value = kind === "glob" ? fields.pattern : kind === "grep" ? fields.query
    : name === "workspace_list" && (path === undefined || path === "") ? "." : path;
  if (kind === "read" && value !== "." &&
      (typeof value !== "string" || !isAssistantWorkspacePath(value))) return;
  if (kind === "read" && value === "." && name !== "workspace_list") return;
  if (kind !== "read" && typeof value === "string" && value.length > 128) return;
  return safeWorkspaceToolArgument(kind, value, secrets);
}
const trackedNames = new Set<string>([
  ...readNames,
  fileCreateOperation,
  "workspace_replace",
  createProjectPipelineToolName,
  "bash_check",
  "bash",
  "web_search",
  "web_fetch",
  "resolve_git_conflict",
  "propose_action",
  "read_desktop_diagnostics",
  "skill",
]);

// Projection only; this list cannot change the runtime's tool catalogue.
const nativeClaudeActivityNames = new Set([
  "bash", "file.edit", "read", "glob", "grep",
  "web_search", "web_fetch", "skill",
]);

const safePath = z.string().refine((value) => isAssistantWorkspacePath(value));
const readPath = z
  .string()
  .refine((value) => isAssistantWorkspacePath(value, true));

const webReason = z.enum(["invalid_input", "unsafe_url", "exa_access", "exa_rate_limit", "exa_response", "exa_unavailable", "cancelled", "timeout"]);
const webText = (max: number) => z.string().min(1).max(max).refine(displayableWebText);
const webUrl = z.string().refine((s) => !!assistantWebUrl(s));
const webSource = z.strictObject({ title: webText(220).or(z.literal("")), url: webUrl });
const shellReceipt = z.strictObject({
  operation: z.literal("bash"),
  command: z.string().min(1).max(16_384),
  workingDirectory: z.string().min(1).max(4_096),
  stdout: z.string().max(16_384),
  stderr: z.string().max(16_384),
  exitCode: z.number().int().min(0).max(255),
  truncated: z.literal(true).optional(),
});

const nativeBashReceipt = shellReceipt.omit({ stdout: true, stderr: true, exitCode: true })
  .extend({ command: shellReceipt.shape.command.optional(), output: z.string().max(8192),
    exitCode: shellReceipt.shape.exitCode.optional() })
  .refine(r => r.command !== undefined || r.output.length > 0 || r.exitCode !== undefined);

/** Only accept the structured receipts issued by the Desktop executor.
 * The legacy audit log owns all other captured diagnostics. */
const receiptSchema = z.discriminatedUnion("operation", [
  z.strictObject({
    operation: z.literal("file.edit"),
    tool: z.enum(["Edit","Write"]).optional(),
    path: gitFilePathSchema.refine(p => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]/u.test(p)).optional(),
    reason: z.enum(CLAUDE_FILE_ACTIVITY_REASONS).optional(),
    completed: z.literal(true).optional(),
  }).refine(r => (r.reason !== undefined) !== (r.completed === true)),
  z.strictObject({
    operation: z.literal("web_search"), query: webText(500),
    sources: z.array(webSource).max(5).optional(), reason: webReason.optional(),
  }).refine((row) => row.reason ? row.sources === undefined : row.sources !== undefined),
  z.strictObject({
    operation: z.literal("web_fetch"), url: webUrl, title: webText(220).optional(), text: webText(4000).optional(),
    returnedUrl: webUrl.optional(), reason: webReason.optional(),
  }).refine((row) => row.reason ? !row.title && !row.text && !row.returnedUrl : !!(row.title || row.text)),

  z
    .object({
      operation: z.enum(readNames),
      read: z.literal(true),
      path: readPath.optional(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("workspace_replace"),
      path: safePath,
      written: z.literal(true),
    })
    .strict(),
  z.object({ operation: z.literal(fileCreateOperation), path: z.string().refine(isCreatedWorkspacePath), created: z.literal(true) }).strict(),
  z
    .object({
      operation: z.literal(createProjectPipelineToolName),
      path: z.string().refine(isCreatedProjectPipelinePath),
      created: z.literal(true),
    })
    .strict(),
  z
    .object({
      operation: z.literal("bash_check"),
      path: safePath,
      check: z.enum(["shell-syntax", "no-conflict-markers"]),
      exitCode: z.number().int().nullable(),
    })
    .strict(),
  z
    .object({
      operation: z.literal("resolve_git_conflict"),
      path: safePath,
      status: z.enum(["saved", "not-saved", "partial", "uncertain"]),
      worktreePublished: z.boolean(),
      indexPublished: z.boolean(),
    })
    .strict(),
]);

export function verifiedReceipt(receipt: string, name: string): boolean {
  if (typeof receipt !== "string" || receipt.length > (name === "bash" ? 49_152 : 13_000)) return false;
  try {
    const value = JSON.parse(receipt);
    if (name === "bash" && (shellReceipt.safeParse(value).success || nativeBashReceipt.safeParse(value).success))
      return Buffer.byteLength(receipt) <= 49_152;
    if (receipt.length > 13_000) return false;
    if ((name === "bash_check" || name === "bash") && value?.operation === name && value.check === "pipeline-info") {
      const { operation, check, path, ...result } = value;
      return typeof path === "string" && isCreatedProjectPipelinePath(path) && pipelineInfoResultSchema.safeParse(result).success;
    }
    const parsed = receiptSchema.safeParse(value);
    return parsed.success && parsed.data.operation === name;
  } catch {
    return false;
  }
}

function succeeded(name: string, result: unknown): boolean {
  const data = result as Record<string, unknown> | undefined | null;
  switch (name) {
    case "bash_check":
    case "bash":
      return data?.exitCode === 0 && data.reason === undefined;
    case "resolve_git_conflict":
      return (
        data?.status === "saved" &&
        data.worktreePublished === true &&
        data.indexPublished === true
      );
    case "workspace_replace":
      return data?.replaced === true;
    case fileCreateOperation:
      return data?.created === true && typeof data.path === "string" && isCreatedWorkspacePath(data.path);
    case createProjectPipelineToolName:
      return data?.created === true && typeof data.path === "string" &&
        isCreatedProjectPipelinePath(data.path);
    default:
      // Current read tools report failed operations by rejecting their calls.
      return true;
  }
}

type TerminalState = Exclude<AssistantToolActivity["state"], "running">;
type ActiveTool = {
  id: number;
  record(receipt: string): void;
  background(status:NonNullable<AssistantToolActivity["background"]>): void;
  nativeArgument(value: string): void;
  complete(result: unknown): void;
  finish(state: TerminalState, pipelineCreateFailure?: unknown): void;
  failRead(error: unknown): void;
};

/** Per-turn projection, not the authority to invoke a tool. It records only
 * allowlisted Desktop operation names and independently verified receipts. */
export class AssistantToolLedger {
  private readonly rows: AssistantToolActivity[] = [];
  private closed = false;

  constructor(private readonly onChange: () => void) {}

  start(name: string, argument?: string): ActiveTool | undefined {
    return trackedNames.has(name) ? this.add(name, argument, false) : undefined;
  }

  startNative(name: string, argument?: string): ActiveTool | undefined {
    return nativeClaudeActivityNames.has(name) ? this.add(name, argument, true) : undefined;
  }

  private add(name: string, argument: string | undefined, native: boolean): ActiveTool | undefined {
    if (this.closed || this.rows.length >= assistantToolCallLimit) return;
    const row: AssistantToolActivity = {
      id: this.rows.length + 1,
      name,
      state: "running",
      ...((name === "web_search" || name === "web_fetch") && argument && argument.length <= 1800 &&
        displayableWebText(argument) && { argument }),
      ...(readToolNames.has(name) && argument && { argument }),
      ...(name === "skill" && (native ? isAssistantActivitySkillId(argument) : isAssistantSkillId(argument)) && { argument }),
      ...(native && ["bash", "file.edit", "read", "glob", "grep"].includes(name) &&
        argument && { argument }),
    };
    this.rows.push(row);
    this.notify();
    const finish = (state: TerminalState, pipelineCreateFailure?: unknown) => {
      if (row.state !== "running") return;
      row.state = state;
      if (
        state === "failed" &&
        (name === createProjectPipelineToolName || name === "propose_action") &&
        row.receipt === undefined &&
        isAssistantPipelineCreateFailure(pipelineCreateFailure)
      )
        row.pipelineCreateFailure = pipelineCreateFailure;
      this.notify();
    };
    return {
      id: row.id,
      background: status=>{
        if(!native || name!=="bash" || (row.background && row.background.id!==status.id)) return;
        row.background={...status};
        // Bash successfully dispatched this native job; its own outcome is separate.
        row.state="completed";
        if(!this.closed) this.notify();
      },
      nativeArgument: (value) => {
        if (!native || this.closed || row.state !== "running" || row.argument !== undefined ||
            !value || (name === "skill" && !isAssistantActivitySkillId(value))) return;
        row.argument = value;
        this.notify();
      },
      record: (receipt) => {
        if (
          this.closed ||
          (row.state !== "running" && row.state !== "cancelled") ||
          row.receipt !== undefined ||
          !verifiedReceipt(receipt, name)
        )
          return;
        // A call interrupted immediately after publishing can still have a
        // verified receipt. Attach it without rewriting its terminal state.
        // Preserve the exact string so the durable entry isn't duplicated.
        row.receipt = receipt;
        this.notify();
      },
      complete: (result) =>
        finish(succeeded(name, result) ? "completed" : "failed"),
      finish,
      failRead: (error) => {
        if (row.state !== "running" || !readToolNames.has(name)) return;
        row.readFailure = workspaceReadFailure(error);
        finish("failed");
      },
    };
  }

  snapshot(): AssistantToolActivity[] {
    return this.rows.map((row) => ({ ...row }));
  }

  settleRunning(state:"cancelled"|"unknown"): void {
    this.closed = true;
    let changed = false;
    for (const row of this.rows) {
      if (row.state !== "running") continue;
      row.state = state;
      changed = true;
    }
    if (changed) this.notify();
  }

  private notify(): void {
    try {
      this.onChange();
    } catch {
      // Progress is observational and must not change a tool's outcome.
    }
  }
}
