import { processCatalogs, catalogSkillIds } from "../../shared/assistant-process-catalogs";
import {
  CircleAlert,
  FileCode,
  Folder,
  GitCommitHorizontal,
  GitMerge,
  Paperclip,
  SquareTerminal,
  TextQuote,
  X,
} from "lucide-react";
import { useId, useRef, useState } from "react";
import type { AssistantNativeContextItem } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import {
  GIT_CONFLICT_SKILL_ID,
  isAssistantGitContext,
  type AssistantGitContextItem,
} from "../../shared/assistant-git-context";
import { isOverviewPath } from "../../shared/project-overview";
import { useLocale } from "../useLocale";
import type { Evidence } from "./compose";

type BadgeItem =
  | AssistantNativeContextItem
  | { kind: "desktop-error"; text: string; pending?: boolean }
  | { kind: "composer-attachment"; attachment: Evidence };

const documentKinds = new Set([
  "pipeline",
  "pipeline.path",
  "workflow",
  "config",
  "dockerfile",
  "profile",
  "tool",
  "file",
]);

function GitPreview({ item }: { item: AssistantGitContextItem }) {
  return (
    <>
      {item.kind === "git-commit" ? (
        <>
          <p>{t("assistantErrors.gitWorkspaceDiff")}</p>
          {item.files.map((file) => (
            <div key={file.path}>
              <code>{file.path}</code>
              {file.change === "patch" || file.change === "text" ? (
                file.text ? (
                  <pre tabIndex={0}>{file.text}</pre>
                ) : (
                  !file.truncated && <p>{t("assistantErrors.gitSideEmpty")}</p>
                )
              ) : (
                <p>
                  {t(
                    file.change === "binary"
                      ? "assistantErrors.gitBinary"
                      : file.change === "empty"
                        ? "assistantErrors.gitEmpty"
                        : "assistantErrors.gitUnavailable",
                  )}
                </p>
              )}
              {file.truncated && <p>{t("assistantErrors.gitTruncated")}</p>}
            </div>
          ))}
        </>
      ) : (
        <>
          <p title={GIT_CONFLICT_SKILL_ID}>{t("assistantErrors.gitSkill")}</p>
          <p>
            {item.operation !== "none"
              ? t("assistantErrors.gitOperation", { operation: item.operation })
              : t("assistantErrors.gitUnmerged")}
          </p>
          {item.paths.length > 0 ? (
            <ul>
              {item.paths.map((path) => (
                <li key={path}>
                  <code>{path}</code>
                </li>
              ))}
            </ul>
          ) : (
            !item.omitted && <p>{t("assistantErrors.gitNoUnmerged")}</p>
          )}
          {item.focus && (
            <>
              <p>{t("assistantErrors.gitFocus", { path: item.focus.path })}</p>
              {!item.focus.block ? (
                <p>{t("assistantErrors.gitNoBlock")}</p>
              ) : (
                (["base", "current", "incoming", "result"] as const).map(
                  (side) => {
                    const value = item.focus!.block![side];
                    const labels = {
                      base: "assistantErrors.gitSideBase",
                      current:
                        item.operation === "rebase"
                          ? "assistantErrors.gitRebaseCurrent"
                          : "assistantErrors.gitSideCurrent",
                      incoming:
                        item.operation === "rebase"
                          ? "assistantErrors.gitRebaseIncoming"
                          : "assistantErrors.gitSideIncoming",
                      result: "assistantErrors.gitResult",
                    } as const;
                    return (
                      <div key={side}>
                        <strong>{t(labels[side])}</strong>
                        {value ? (
                          <pre tabIndex={0}>{value}</pre>
                        ) : (
                          <p>
                            {t(
                              value === null
                                ? "assistantErrors.gitSideAbsent"
                                : "assistantErrors.gitSideEmpty",
                            )}
                          </p>
                        )}
                      </div>
                    );
                  },
                )
              )}
            </>
          )}
        </>
      )}
      {item.omitted && (
        <p>{t("assistantErrors.gitOmittedCount", { count: item.omitted })}</p>
      )}
    </>
  );
}

export function AssistantContextBadge({
  item,
  onRemove,
}: {
  item: BadgeItem;
  onRemove?: () => void;
}) {
  useLocale();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const git = isAssistantGitContext(item) ? item : undefined;
  const catalog = processCatalogs.find(row => row.kind === (item.kind === "composer-attachment" ? item.attachment.kind : item.kind));
  const fragment = item.kind === "fragment";
  const error = item.kind === "desktop-error";
  const terminal = item.kind === "terminal-output";
  const attachment =
    item.kind === "composer-attachment" ? item.attachment : undefined;
  const folder =
    (attachment?.kind === "pipeline" || attachment?.kind === "workflow") &&
    attachment.title === attachment.text &&
    attachment.title.endsWith("/") &&
    isOverviewPath(attachment.title.slice(0, -1));
  const attachmentFile =
    attachment?.kind !== undefined &&
    documentKinds.has(attachment.kind) &&
    isOverviewPath(attachment.title);
  const file =
    item.kind === "pipeline-file" ||
    item.kind === "workspace-file" ||
    attachmentFile;
  const running = terminal && item.running === true;
  const runningLabel = running
    ? t("assistant.contextTerminalRunning")
    : undefined;
  const statusId = `${id}-status`;
  const path = catalog
    ? catalog.path
    : "path" in item
      ? item.path
      : folder || attachmentFile
        ? attachment?.title
        : undefined;
  const type = t(
    git
      ? git.kind === "git-commit"
        ? "assistantErrors.commitFiles"
        : "assistantErrors.gitConflicts"
      : error
        ? "assistantErrors.detailsBadge"
        : catalog || folder
          ? "assistant.contextFolder"
          : fragment || attachment?.kind === "fragment"
            ? "assistant.contextFragment"
            : terminal || attachment?.kind === "terminal"
              ? "assistant.contextTerminal"
              : file
                ? "assistant.contextFile"
                : "assistant.contextAttachment",
  );
  const name = git
    ? t("assistantErrors.gitBadgeCount", {
        label: type,
        count:
          (git.kind === "git-commit" ? git.files.length : git.paths.length) +
          (git.omitted ?? 0),
      })
    : error
      ? type
      : catalog ? t(catalog.label) : path === ".goga/pipelines/"
        ? t("project.pipelines")
        : path === ".goga/workflows/"
          ? t("project.workflows")
          : path
            ? path.replace(/\/$/, "").split("/").at(-1)!
            : fragment || terminal
              ? item.title
              : (attachment?.title ?? type);
  const fullName = catalog ? name : (path ?? name);
  const preview = t("assistant.contextPreview", { name: fullName });
  const Icon = git
    ? git.kind === "git-commit"
      ? GitCommitHorizontal
      : GitMerge
    : error
      ? CircleAlert
      : catalog || folder
        ? Folder
        : fragment || attachment?.kind === "fragment"
          ? TextQuote
          : terminal || attachment?.kind === "terminal"
            ? SquareTerminal
            : file
              ? FileCode
              : Paperclip;
  const shortName = terminal
    ? t("assistant.contextTerminalCount", {
        name,
        count: item.output ? item.output.split("\n").length : 0,
      })
    : name;

  return (
    <div
      className="assistant-context-badge-item"
      role="group"
      aria-label={type}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !expanded) return;
        event.preventDefault();
        event.stopPropagation();
        setExpanded(false);
        trigger.current?.focus();
      }}
    >
      <div className="assistant-context-badge">
        <button
          ref={trigger}
          type="button"
          className="assistant-context-badge-open"
          aria-label={preview}
          aria-describedby={running ? statusId : undefined}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={() => setExpanded((open) => !open)}
        >
          <Icon
            className="assistant-context-badge-icon"
            size={14}
            aria-hidden="true"
          />
          <span className="assistant-context-badge-label">
            {!git && type !== shortName && (
              <span className="assistant-context-badge-type">{type}</span>
            )}
            <span className="assistant-context-badge-name" title={path ?? name}>
              {shortName}
            </span>
            {running && (
              <span id={statusId} className="assistant-context-badge-status">
                {runningLabel}
              </span>
            )}
          </span>
        </button>
        {onRemove && (
          <button
            type="button"
            className="assistant-context-badge-remove"
            aria-label={t("assistant.remove", { name: fullName })}
            onClick={onRemove}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      <section
        id={id}
        className={
          git
            ? "assistant-context-badge-preview assistant-git-badge-preview"
            : "assistant-context-badge-preview"
        }
        tabIndex={git ? 0 : undefined}
        aria-label={preview}
        hidden={!expanded}
      >
        {expanded &&
          (git ? (
            <GitPreview item={git} />
          ) : terminal ? (
            <>
              {item.command !== undefined ? (
                <>
                  <p>{t("assistant.contextTerminalCommand")}</p>
                  <pre tabIndex={0}>{item.command}</pre>
                  {running ? (
                    <p>{runningLabel}</p>
                  ) : (
                    item.exitCode !== undefined && (
                      <p>
                        {t("assistant.contextTerminalExit", {
                          code: item.exitCode,
                        })}
                      </p>
                    )
                  )}
                </>
              ) : (
                <p>{t("assistant.contextTerminalOutputOnly")}</p>
              )}
              {item.output ? (
                <>
                  <p>{t("assistant.contextTerminalOutput")}</p>
                  <pre tabIndex={0}>{item.output}</pre>
                </>
              ) : (
                <p>
                  {t(
                    running
                      ? "assistant.contextTerminalNoOutputYet"
                      : "assistant.contextTerminalNoOutput",
                  )}
                </p>
              )}
              {item.truncated && (
                <p>{t("assistant.contextTerminalTruncated")}</p>
              )}
            </>
          ) : error ? (
            item.text ? (
              <pre tabIndex={0}>{item.text}</pre>
            ) : (
              <p role="status">
                {t(
                  item.pending
                    ? "assistantErrors.detailsLoading"
                    : "assistantErrors.diagnoseMissing",
                )}
              </p>
            )
          ) : catalog ? (
            <>
              <code>{catalog.path}</code>
              <p>{t("assistant.contextFolderNote")}</p>
              <p>{t("assistant.processRelatedSkills")}</p>
              <ul>{catalogSkillIds(catalog.kind).map(id => <li key={id}><code>{id}</code></li>)}</ul>
            </>
          ) : item.kind === "composer-attachment" ? (
            item.attachment.text ? (
              <pre tabIndex={0}>{item.attachment.text}</pre>
            ) : (
              <code>{item.attachment.title}</code>
            )
          ) : fragment ? (
            <pre tabIndex={0}>{item.text}</pre>
          ) : (
            <>
              <code>{path}</code>
              <p>{t("assistant.contextFileNote")}</p>
            </>
          ))}
      </section>
    </div>
  );
}
