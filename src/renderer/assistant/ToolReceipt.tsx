import type { AssistantTraceObservation } from "../../shared/assistant-trace-observation";
import { useEffect,useRef,useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import {
  isAssistantCatalogDocumentName,
  isAssistantPipelineCreateFailure,
  isAssistantActivitySkillId,
  type ClaudeFileActivityReason,
  isAssistantWorkspaceToolArgument,
  isAssistantWorkspaceReadFailure,
  isAssistantWorkspaceToolName,
  type AssistantToolActivity,
  type AssistantBackgroundTask,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { isAssistantWorkspaceLocatorPath } from "../../shared/assistant-workspace-path";
import { isOverviewPath } from "../../shared/project-overview";
import { useLocale } from "../useLocale";

const operationLabels = {
  "file.create": "assistant.interactionCreateFile",
  "file.edit": "assistant.interactionEditFile",
  patch: "assistant.interactionEditFile",
  workspace_list: "assistant.toolListWorkspace",
  workspace_find: "assistant.toolFindWorkspace",
  workspace_search: "assistant.toolSearchWorkspace",
  workspace_read: "assistant.toolReadWorkspace",
  workspace_replace: "assistant.toolReplaceWorkspace",
  create_project_pipeline: "assistant.toolCreatePipeline",
  propose_action: "assistant.toolPrepareAction",
  git_status: "assistant.toolGitStatus",
  git_diff: "assistant.gitDiff",
  git_conflict: "assistant.toolReadConflict",
  resolve_git_conflict: "assistant.toolResolveConflict",
  bash_check: "assistant.toolBashCheck",
} as const;

// The harness names are identifiers. Keep them distinct from the localized
// descriptions of older Desktop operations in saved conversations.
const nativeWorkspaceTools = {
  read: { name: "Read", argumentLabel: "assistant.toolPath" },
  glob: { name: "Glob", argumentLabel: "assistant.toolPattern" },
  grep: { name: "Grep", argumentLabel: "assistant.toolQuery" },
} as const;

const patchToolReasons = {
  review_unavailable: "assistant.toolPatchReviewUnavailable",
  save_unverified: "assistant.toolPatchSaveUnverified",
} as const;

const pipelineInfoReasons = {
  invalid_request: "assistant.pipelineInfoReason.invalid_request",
  file_unavailable: "assistant.pipelineInfoReason.file_unavailable",
  changed: "assistant.pipelineInfoReason.changed",
  command_failed: "assistant.pipelineInfoReason.command_failed",
  invalid_card: "assistant.pipelineInfoReason.invalid_card",
  unavailable: "assistant.pipelineInfoReason.unavailable",
  timeout: "assistant.pipelineInfoReason.timeout",
  output_limit: "assistant.pipelineInfoReason.output_limit",
} as const;

const webToolReasons = {
  invalid_input: "assistant.webToolReason.invalid_input",
  unsafe_url: "assistant.webToolReason.unsafe_url",
  exa_access: "assistant.webToolReason.exa_access",
  exa_rate_limit: "assistant.webToolReason.exa_rate_limit",
  exa_response: "assistant.webToolReason.exa_response",
  exa_unavailable: "assistant.webToolReason.exa_unavailable",
  cancelled: "assistant.webToolReason.cancelled",
  timeout: "assistant.webToolReason.timeout",
} as const;

const pipelineDiagnosticCodes = [
  "unknown_stage", "duplicate_stage", "invalid_dependency", "invalid_workflow", "invalid_yaml",
  "pipeline_missing", "invalid_pipeline", "template_error", "environment", "command_error",
] as const;

function pipelineDiagnostic(value: unknown) {
  if (!value || typeof value !== "object") return undefined;
  const { code, line, column } = value as Record<string, unknown>;
  const known = pipelineDiagnosticCodes.find((item) => item === code);
  if (!known) return undefined;
  const position = typeof line === "number" && Number.isSafeInteger(line) && line > 0
    ? typeof column === "number" && Number.isSafeInteger(column) && column > 0
      ? t("assistant.pipelineInfoLineColumn", { line, column })
      : t("assistant.pipelineInfoLine", { line })
    : undefined;
  return { message: t(`assistant.pipelineInfoDiagnostic.${known}`), position };
}

const stateLabels = {
  running: "assistant.toolRunning",
  completed: "assistant.toolCompleted",
  failed: "assistant.toolFailed",
  cancelled: "assistant.toolCancelled",
  unknown: "assistant.toolUnknown",
} as const;

function decode(receipt?: string): Record<string, unknown> | undefined {
  try {
    const row: unknown = JSON.parse(receipt ?? "");
    if (row && typeof row === "object" && !Array.isArray(row))
      return row as Record<string, unknown>;
  } catch {
    /* Older host diagnostics can be plain text. */
  }
  return undefined;
}

/** Only a persisted host receipt can invalidate a newly created catalog file. */
export function createdWorkspacePath(receipt?: string): string | undefined {
  const row = decode(receipt);
  if (
    !row || Object.keys(row).length !== 3 ||
    row.created !== true ||
    typeof row.path !== "string"
  ) return undefined;
  if (row.operation === "file.create") return isOverviewPath(row.path) ? row.path : undefined;
  if (row.operation !== "create_project_pipeline") return undefined;
  const name = /^\.goga\/pipelines\/([^/]+)\.yml$/.exec(row.path)?.[1];
  return isAssistantCatalogDocumentName(name) ? row.path : undefined;
}

function receiptState(
  row?: Record<string, unknown>,
): AssistantToolActivity["state"] | undefined {
  if (!row) return undefined;
  if (typeof row.exitCode === "number")
    return row.exitCode === 0 ? "completed" : "failed";
  if (row.exitCode === null) return "failed";
  if (row.operation === "web_search" || row.operation === "web_fetch") {
    if (typeof row.reason === "string" && Object.hasOwn(webToolReasons, row.reason))
      return row.reason === "cancelled" ? "cancelled" : "failed";
    if (row.reason !== undefined) return undefined;
    const returned = row.operation === "web_search" ? Array.isArray(row.sources) : !!(text(row.title) || text(row.text));
    return returned ? "completed" : undefined;
  }
  if (
    row.status === "saved" ||
    row.read === true ||
    row.written === true ||
    typeof row.diff === "string"
  )
    return "completed";
  if (
    typeof row.status === "string" &&
    ["not-saved", "partial", "uncertain"].includes(row.status)
  )
    return "failed";
  return undefined;
}

type Item = {
  background?: AssistantBackgroundTask;
  key: string;
  name?: string;
  state?: AssistantToolActivity["state"];
  argument?: string;
  receipt?: string;
  pipelineCreateFailure?: AssistantToolActivity["pipelineCreateFailure"];
  readFailure?: AssistantToolActivity["readFailure"];
};

function activityRows(
  activity: readonly AssistantToolActivity[],
  receipts: readonly string[],
): Item[] {
  const correlated = new Map<string, number>();
  const items: Item[] = activity.map(
    ({ id, name, state, argument, receipt, background, pipelineCreateFailure, readFailure }) => {
      if (receipt !== undefined)
        correlated.set(receipt, (correlated.get(receipt) ?? 0) + 1);
      return { key: "call-" + id, name, state, argument, receipt, background, pipelineCreateFailure, readFailure };
    },
  );
  receipts.forEach((receipt, index) => {
    const matches = correlated.get(receipt) ?? 0;
    if (matches > 0) {
      correlated.set(receipt, matches - 1);
    } else {
      items.push({ key: "receipt-" + index, receipt });
    }
  });
  return items;
}

type Receipt = NonNullable<ReturnType<typeof decode>>;
type Field = { label: string; value: string };

function text(value: unknown, max = Infinity): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
}

function pipelineInfo(row: Receipt) {
  const stageIds = row.stageIds;
  const ids = row.reason === undefined && row.exitCode === 0 &&
    Array.isArray(stageIds) && row.stageCount === stageIds.length &&
    stageIds.every((id): id is string => typeof id === "string" &&
      /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}._:@-]{0,179}$/u.test(id))
    ? stageIds : undefined;
  const diagnostic = ids ? undefined : pipelineDiagnostic(row.diagnostic);
  const reason = ids ? undefined :
    typeof row.reason === "string" && Object.hasOwn(pipelineInfoReasons, row.reason)
      ? t(pipelineInfoReasons[row.reason as keyof typeof pipelineInfoReasons])
      : t("assistantHost.pipelineInfoFailed");
  return { ids, diagnostic, reason };
}

function commandFromPipelinePath(value: unknown): string | undefined {
  const name = typeof value === "string" ? /^\.goga\/pipelines\/([^/]+)\.yml$/.exec(value)?.[1] : undefined;
  if (!isAssistantCatalogDocumentName(name)) return undefined;
  // Modern Bash accepts an unquoted catalog stem, unlike the legacy
  // pipeline check's presentation of the configured Goga command.
  return "goga pipeline " + name + " --info";
}

function Fields({ fields }: { fields: Field[] }) {
  return <dl className="assistant-tool-fields">
    {fields.map(({ label, value }) => <div key={label}>
      <dt>{label}</dt><dd>{value}</dd>
    </div>)}
  </dl>;
}

function ToolDetails({ fields, result, state }: {
  fields: Field[];
  result?: ReactNode;
  state?: Item["state"];
}) {
  return <div className="assistant-tool-details">
    <section>
      <h4>{t("assistant.toolCallContext")}</h4>
      {fields.length ? <Fields fields={fields} /> : <p>{t("assistant.toolNoInput")}</p>}
    </section>
    <section>
      <h4>{t("assistant.toolResult")}</h4>
      {result ?? <p>{t(state === "running" ? "assistant.toolPendingResult" : "assistant.toolNoResult")}</p>}
    </section>
  </div>;
}

const exitCode = (value: unknown): string | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) ? String(value) : value === null ? "—" : undefined;

function BashOutput({ label, output }: { label: string; output: string }) {
  return <div>
    <span className="assistant-tool-hint">{label}</span>
    <pre className="assistant-tool-log" aria-label={label} tabIndex={0}>{output}</pre>
  </div>;
}

function StructuredToolDetails({ name, item, row, state }: {
  name: "shell" | "bash" | "web_search" | "web_fetch";
  item: Item;
  row?: Receipt;
  state?: Item["state"];
}) {
  // New tool details have a small fixed vocabulary. Never fall through to the
  // legacy raw receipt display for them.
  const receipt = row?.operation === name ? row : undefined;
  let fields: Field[] = [];
  let result: ReactNode;
  if (name === "shell" || name === "bash") {
    const info = name === "shell" && row?.operation === "pipeline_info" ? row
      : name === "bash" && receipt?.check === "pipeline-info" ? receipt
      : undefined;
    // Native Bash may return a failure without reporting the command. Render
    // the fields that actually arrived; a missing input must not hide output.
    const shellResult = row?.operation === "bash" && row.check === undefined ? row : undefined;
    const command = text(shellResult?.command, 16_384) ?? text(item.argument, 16_384) ?? commandFromPipelinePath(info?.path);
    const directory = text(shellResult?.workingDirectory, 4_096);
    if (directory) fields.push({ label: t("assistant.bashWorkingDirectory"), value: directory });
    if (command) fields.push({ label: t("assistant.toolCommand"), value: command });
    if (item.background) {
      const bg = item.background;
      result = <>
        <p>{t("assistant.backgroundCommand")}</p>
        {typeof bg.exitCode==="number" && <Fields fields={[{label:t("assistant.toolExitCode"),value:String(bg.exitCode)}]}/>}
        {bg.output && <BashOutput label={t("assistant.toolCommandOutput")} output={bg.output}/>}
        {bg.truncated && <p>{t("assistant.partialReceipt")}</p>}
      </>;
    } else if (shellResult) {
      const code = exitCode(shellResult.exitCode);
      const stdout = text(shellResult.stdout, 16_384);
      const stderr = text(shellResult.stderr, 16_384);
      const output = text(shellResult.output, 8_192);
      if (code !== undefined || stdout || stderr || output || shellResult.truncated === true)
        result = <>
          {code !== undefined && <Fields fields={[{ label: t("assistant.toolExitCode"), value: code }]} />}
          {stdout && <BashOutput label={t("assistant.toolStandardOutput")} output={stdout} />}
          {stderr && <BashOutput label={t("assistant.toolStandardError")} output={stderr} />}
          {output && <pre className="assistant-tool-log" tabIndex={0}>{output}</pre>}
          {shellResult.truncated === true && <p>{t("assistant.partialReceipt")}</p>}
        </>;
    } else if (name === "shell" && !info) {
      const code = exitCode(receipt?.exitCode);
      const output = text(receipt?.output, 2048);
      if (code !== undefined || output || receipt?.truncated === true)
        result = <>
          {code !== undefined && <Fields fields={[{ label: t("assistant.toolExitCode"), value: code }]} />}
          {output && <BashOutput label={t("assistant.toolCommandOutput")} output={output} />}
          {receipt?.truncated === true && <p>{t("assistant.partialReceipt")}</p>}
        </>;
    } else if (info) {
      const { ids, diagnostic, reason } = pipelineInfo(info);
      const code = exitCode(info.exitCode);
      result = <>
        {code !== undefined && <Fields fields={[{ label: t("assistant.toolExitCode"), value: code }]} />}
        {diagnostic && <p>{diagnostic.message}</p>}
        {diagnostic?.position && <p>{diagnostic.position}</p>}
        {reason && <p>{reason}</p>}
        {!!ids?.length && <pre className="assistant-tool-log" tabIndex={0}
          aria-label={t("assistant.toolCommandOutput")}>{ids.join("\n")}</pre>}
      </>;
    }
  } else {
    const argument = item.argument ?? text(name === "web_search" ? receipt?.query : receipt?.url);
    if (argument) fields = [{ label: name === "web_search" ? t("assistant.toolQuery") : "URL", value: argument }];
    if (typeof receipt?.reason === "string" && Object.hasOwn(webToolReasons, receipt.reason)) {
      result = <p>{t(webToolReasons[receipt.reason as keyof typeof webToolReasons])}</p>;
    } else if (name === "web_search" && Array.isArray(receipt?.sources)) {
      const links = receipt.sources.flatMap((value: unknown) => {
        if (!value || typeof value !== "object") return [];
        const { title, url } = value as Receipt;
        const address = text(url);
        return address ? [{ title: text(title), url: address }] : [];
      });
      result = links.length ? <ol className="assistant-tool-links">
        {links.map(({ title, url }, index) => <li key={index}>
          {title && title !== url && <span>{title}</span>}<code>{url}</code>
        </li>)}
      </ol> : <p>{t("assistant.toolNoLinks")}</p>;
    } else if (name === "web_fetch" && receipt) {
      const title = text(receipt.title);
      const excerpt = text(receipt.text);
      const returned = text(receipt.returnedUrl);
      const returnedFields: Field[] = [];
      if (title) returnedFields.push({ label: t("assistant.toolPageTitle"), value: title });
      if (excerpt) returnedFields.push({ label: t("assistant.toolExcerpt"), value: excerpt });
      if (returned && returned !== argument)
        returnedFields.push({ label: t("assistant.toolReturnedUrl"), value: returned });
      if (returnedFields.length) result = <Fields fields={returnedFields} />;
    }
  }
  return <ToolDetails fields={fields} result={result} state={state} />;
}

// Native edit receipts describe an operation; they never contain a file preview.
// Accept only the documented result and path fields. Never dump raw SDK payloads.
const fileResultMessages = {
  "outside-workspace": "assistant.nativeFileOutsideWorkspace",
  "review-unavailable": "assistant.nativeFileReviewUnavailable",
  "review-changed": "assistant.nativeFileReviewChanged",
  "not-approved": "assistant.nativeFileNotApproved",
  "invalid-input": "assistant.nativeFileInvalidInput",
  "missing-write-arguments": "assistant.nativeWriteMissingArgs",
  "missing-file-path": "assistant.nativeWriteMissingPath",
  "missing-write-content": "assistant.nativeWriteMissingContent",
  "file-unread": "assistant.nativeFileUnread",
  "operation-failed": "assistant.nativeFileFailed",
} as const satisfies Record<ClaudeFileActivityReason,string>;

function NativeFileDetails({item,row,state}:{item: Item; row?: Receipt; state?: Item["state"]}) {
  const receipt = row?.operation === "file.edit" ? row : undefined;
  const reason = receipt?.reason;
  const outside = reason === "outside-workspace";
  const safePath = (v:unknown):v is string => isOverviewPath(v) && !/[\p{Cf}\p{Cs}\uFFFD]/u.test(v)
    && (!outside || !v.includes("/"));
  const path = safePath(receipt?.path) ? receipt.path : safePath(item.argument) ? item.argument : undefined;
  const message = typeof reason === "string" && Object.hasOwn(fileResultMessages,reason)
    ? t(fileResultMessages[reason as ClaudeFileActivityReason])
    : receipt?.completed === true && state === "completed" ? t("assistant.nativeFileCompleted") : undefined;
  return <ToolDetails state={state}
    fields={path ? [{label:t(outside ? "assistant.nativeFileName" : "assistant.toolPath"),value:path}]
      : reason==="missing-file-path" || reason==="missing-write-arguments"
        ? [{label:t("assistant.toolPath"),value:t("assistant.nativeFileNotSupplied")}] : []}
    result={message && <span className="assistant-tool-hint">{message}</span>} />;
}

function LegacyToolDetails({ item, row, state, name, info, created }: {
  item: Item;
  row?: Receipt;
  name?: string;
  state?: Item["state"];
  info?: ReturnType<typeof pipelineInfo>;
  created?: string;
}) {
  if (name === "file.edit") return <NativeFileDetails item={item} row={row} state={state} />;
  if (name === "patch") {
    const reason = state === "failed" && row?.operation === "patch" &&
      typeof row.reason === "string" && Object.hasOwn(patchToolReasons, row.reason)
      ? patchToolReasons[row.reason as keyof typeof patchToolReasons]
      : undefined;
    return <ToolDetails fields={[]} state={state}
      result={reason && <span className="assistant-tool-hint">{t(reason)}</span>} />;
  }
  const raw = item.receipt;
  const code = exitCode(row?.exitCode);
  const knownOperation = !!name && Object.hasOwn(operationLabels, name);
  const fields: Field[] = [];
  const check = !info && text(row?.check);
  const argument = item.argument;
  const read = name === "workspace_read" || name === "workspace_list" || name === "git_diff" || name === "git_conflict";
  const path = read && isAssistantWorkspaceLocatorPath(argument) ? argument
    : (read || name === "workspace_find" || name === "workspace_search") && !isAssistantWorkspaceLocatorPath(row?.path)
      ? undefined : text(row?.path);
  if ((name === "git_status" && (row?.read === true || argument === ".")) ||
      (name === "workspace_list" && (row?.path === "" || argument === "."))) {
    fields.push({ label: t("assistant.toolPath"), value: t("assistant.toolWorkspaceRoot") });
  } else if (path) {
    fields.push({ label: t("assistant.toolPath"), value: path });
  }
  if ((name === "workspace_find" || name === "workspace_search") &&
      isAssistantWorkspaceToolArgument(name === "workspace_find" ? "glob" : "grep", argument))
    fields.push({ label: t(name === "workspace_find" ? "assistant.toolPattern" : "assistant.toolQuery"), value: argument });
  if (check) fields.push({ label: t("assistant.toolCheck"), value: check });
  const outputs: ReactNode[] = [];
  const hint = (key: string, value: string) =>
    outputs.push(<span key={key} className="assistant-tool-hint">{value}</span>);
  const log = (key: string, value: string) =>
    outputs.push(<pre key={key} className="assistant-tool-log" tabIndex={0}>{value}</pre>);
  if ((item.name === "create_project_pipeline" || item.name === "propose_action") &&
    state === "failed" && !raw && isAssistantPipelineCreateFailure(item.pipelineCreateFailure))
    hint("createFailure", t(`assistant.pipelineCreateError.${item.pipelineCreateFailure}`));
  if (state === "failed" && isAssistantWorkspaceReadFailure(item.readFailure))
    hint("readFailure", t(`assistant.toolReadFailure.${item.readFailure}`));
  if (state === "completed" && row?.read === true)
    hint("readCompleted", t("assistant.toolReadCompleted"));
  if (info?.ids) hint("stageCount", t("assistant.pipelineInfoStages", { count: info.ids.length }));
  if (info?.ids?.length)
    outputs.push(<code key="stageIds" className="assistant-tool-hint">{info.ids.join(", ")}</code>);
  if (info?.diagnostic) hint("diagnostic", info.diagnostic.message);
  if (info?.diagnostic?.position) hint("position", info.diagnostic.position);
  if (info?.reason) hint("reason", info.reason);
  if (code !== undefined) hint("code", t("assistant.exitCode", { code }));
  if (row?.status === "saved") hint("saved", t("assistant.gitSaved"));
  if (row?.status === "partial") hint("partial", t("assistant.toolPartialWrite"));
  if (row?.status === "uncertain") hint("uncertain", t("assistant.toolUncertainWrite"));
  if (state === "cancelled" && created)
    hint("created", t(name === "file.create" ? "assistant.toolFileCreated" : "assistant.toolPipelineCreated"));
  if (state === "cancelled" && row?.written === true)
    hint("written", t("assistant.toolFileUpdated"));
  if (!info) for (const key of ["comparison", "log", "output", "diff"]) {
    const value = text(row?.[key]);
    if (value) log(key, value);
  }
  if (raw && (!row || (!knownOperation && !state && !fields.length && !outputs.length)))
    log("raw", raw);
  if (row?.truncated === true) hint("truncated", t("assistant.partialReceipt"));
  return <ToolDetails fields={fields} result={outputs.length ? outputs : undefined} state={state} />;
}

function ToolState({ state = "unknown" }: { state?: Item["state"] }) {
  return <span className="assistant-tool-state" data-state={state}>
    {t(stateLabels[state])}
  </span>;
}

function toolPresentation(item: Item) {
  const workspaceTool = isAssistantWorkspaceToolName(item.name) ? item.name : undefined;
  // Native reads/searches show call metadata only, never result or receipt bytes.
  const row = workspaceTool ? undefined : decode(item.receipt);
  const name = item.name ?? text(row?.operation);
  const legacyInfo = row?.operation === "bash_check" && row.check === "pipeline-info" ? pipelineInfo(row) : undefined;
  const modernInfo = row?.operation === "bash" && row.check === "pipeline-info" ? pipelineInfo(row) : undefined;
  const nativeInfo = name === "shell" && row?.operation === "pipeline_info" ? pipelineInfo(row) : undefined;
  const label = name === "skill"
    ? (isAssistantActivitySkillId(item.argument) ? t("assistant.toolNamedSkill", {name:item.argument}) : t("assistant.toolSkill"))
    : workspaceTool ? nativeWorkspaceTools[workspaceTool].name
    : name === "file.edit" && row?.operation === name && (row.tool === "Edit" || row.tool === "Write") ? row.tool
    : legacyInfo ? t("assistant.checkSavedPipeline")
    : name === "read_desktop_diagnostics" ? t("assistant.toolDiagnostics")
    : (name === "shell" || name === "bash") ? t("assistant.toolNativeBash") :
    name && Object.hasOwn(operationLabels, name)
      ? t(operationLabels[name as keyof typeof operationLabels])
      : name || t("assistant.receipt");
  return {name, label, row, workspaceTool, legacyInfo, modernInfo, nativeInfo};
}

function ToolActivityItem({ item, unconfirmedLabel, onStopBackground }: {
  item: Item; unconfirmedLabel?: string; onStopBackground?: (id:string)=>Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const {name, label: toolName, row, workspaceTool, legacyInfo, modernInfo, nativeInfo} = toolPresentation(item);
  const label = unconfirmedLabel ?? toolName;
  // A skill load deliberately has no expandable output or instruction body.
  if (name === "skill") {
    return <li className="assistant-tool-item">
      <div className="assistant-tool-line assistant-tool-line-static">
        <span className="assistant-tool-name" title={label}>{label}</span>
        <ToolState state={item.state} />
      </div>
    </li>;
  }
  const created = workspaceTool ? undefined : createdWorkspacePath(item.receipt);
  const info = legacyInfo ?? modernInfo ?? nativeInfo;
  const state = item.background?.state ?? (item.state === "cancelled" || item.state === "running" || item.state === "unknown" ? item.state
    : info ? (info.ids ? "completed" : "failed")
      : item.state ?? (created ? "completed" : receiptState(row)));
  const structured = name === "shell" || name === "bash" || name === "web_search" || name === "web_fetch";
  const argument = workspaceTool && isAssistantWorkspaceToolArgument(workspaceTool, item.argument) ? item.argument : undefined;
  return (
    <li className="assistant-tool-item">
      <details className="assistant-tool-step" onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}>
        <summary className="assistant-tool-line">
          <ChevronRight className="assistant-tool-chevron" size={12} aria-hidden="true" />
          {structured ? <code className="assistant-tool-name">{label}</code>
            : <span className="assistant-tool-name">{label}</span>}
          <ToolState state={state} />
        </summary>
        {open && item.background?.state==="running" && onStopBackground && <StopBackgroundButton taskId={item.background.id} stop={onStopBackground}/>}
        {open && (workspaceTool
          ? <div className="assistant-tool-details">
              {argument === undefined ? <p>{t(workspaceTool === "read" ? "assistant.toolReadNoPath" : "assistant.toolNoInput")}</p> : (
                <Fields fields={[{ label: t(nativeWorkspaceTools[workspaceTool].argumentLabel), value: argument }]} />
              )}
              {workspaceTool === "read" && state === "unknown" && <p>{t("assistant.toolReadUnconfirmed")}</p>}
            </div>
          : structured
          ? <StructuredToolDetails name={name} item={item} row={row} state={state} />
          : <LegacyToolDetails item={item} row={row} state={state} name={name} info={legacyInfo} created={created} />
        )}
      </details>
    </li>
  );
}

export function StopBackgroundButton({taskId,stop}:{taskId:string;stop:(id:string)=>Promise<boolean>}) {
  const [pending,setPending]=useState(false),[failed,setFailed]=useState(false);
  return <><button type="button" disabled={pending} onClick={async()=>{
    setPending(true);setFailed(false);
    try { if(!await stop(taskId)) setFailed(true); } catch { setFailed(true); }
    finally { setPending(false); }
  }}>{t(pending?"assistant.stopping":"assistant.stopBackgroundCommand")}</button>
    {failed && <p role="alert">{t("assistant.backgroundStopUnconfirmed")}</p>}</>;
}

export function ToolActivity({
  activity = [],
  receipts = [],
  backgroundTasks, onStopBackground, debug,
}: {
  debug?: Pick<AssistantTraceObservation,"chatId"|"messageIndex"|"generation"> & {report:(o:AssistantTraceObservation)=>void};
  backgroundTasks?: readonly AssistantBackgroundTask[];
  onStopBackground?: (id:string)=>Promise<boolean>;
  activity?: readonly AssistantToolActivity[];
  receipts?: readonly string[];
}) {
  const [open, setOpen] = useState(false);
  useLocale();
  const rows = activityRows(activity, receipts).map(item => item.background ? {
    ...item, background: backgroundTasks?.find(task => task.id === item.background?.id) ??
      (item.background.state === "running" ? {...item.background, state: "unknown" as const} : item.background),
  } : item);
  const observed=useRef(new Map<string,string>());
  useEffect(()=>{
    if(!debug)return;
    const before=observed.current, next=new Map<string,string>();
    rows.forEach((row,i)=>{
      const state=row.background?.state??row.state;
      const key=JSON.stringify([debug.chatId,debug.generation,debug.messageIndex,row.key]);
      const reason=state==="unknown" ?
        (activity[i]?.background?.state==="running" && !backgroundTasks?.some(task=>task.id===row.background?.id)?"missing_task":"persisted") :
        before.has(key)?"visible_again":undefined;
      if(state==="unknown" && reason)next.set(key,reason);
      if(!reason || !state || before.get(key)===reason)return;
      try{debug.report({chatId:debug.chatId,generation:debug.generation,messageIndex:debug.messageIndex,
        ordinal:i+1,activityId:activity[i]?.id,jobId:row.background?.id,state,reason});}catch{/* Display does not depend on diagnostics. */}
    });
    observed.current=next;
  });
  if (!activity.length && !receipts.length) return null;
  // Identify the exact row, including repeated calls to the same tool, without
  // putting commands, arguments, paths or receipt contents into the heading.
  const unconfirmed = new Map<string, string>();
  rows.forEach((item, i) => {
    if ((item.background?.state ?? item.state) === "unknown")
      unconfirmed.set(item.key, t("assistant.toolNumberedCall", {name:toolPresentation(item).label, number:i+1}));
  });
  return (
    <details
      className="assistant-tools"
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary><span>{t("assistant.toolsSummary", { count: rows.length })}</span>
        {unconfirmed.size > 0 && <span className="assistant-tools-unknown"> · {t("assistant.toolsUnconfirmed", {
          calls:[...unconfirmed.values()].join(", "),
        })}</span>}
      </summary>
      {open && (
        <ul className="assistant-tools-list">
          {rows.map((item) => (
            <ToolActivityItem key={item.key} item={item} unconfirmedLabel={unconfirmed.get(item.key)}
              onStopBackground={onStopBackground} />
          ))}
        </ul>
      )}
    </details>
  );
}
