import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "../shared/i18n";
import type { Project } from "../shared/types";
import {
  topicContextRefSchema,
  type WorktreeRecord,
} from "../shared/worktrees";
import { RunActionButton } from "./RunActionButton";
import { contextRef, contextRequestKey } from "./topic-context";
import { workspacePath } from "./workspace-context";

export function WorkspacePath({
  project,
  owner,
  onError,
}: {
  project?: Project;
  owner: WorktreeRecord | null;
  onError(error: unknown): void;
}) {
  const { full, display } = workspacePath(project, owner);
  const topicCopyable =
    owner &&
    owner.projectId === project?.id &&
    owner.storageKind === "clone" &&
    owner.ownership === "managed" &&
    owner.state === "ready" &&
    !owner.compatibility &&
    !owner.preparation &&
    !owner.reason &&
    !owner.deletedAt &&
    !!full &&
    topicContextRefSchema.safeParse(contextRef(owner)).success &&
    typeof window.goga?.copyTopicContextPath === "function";
  const copy = topicCopyable
    ? () => window.goga.copyTopicContextPath(contextRef(owner))
    : !owner && project && full && typeof window.goga?.copyProjectPath === "function"
      ? () => window.goga.copyProjectPath(project.id)
      : undefined;
  return (
    <div
      className={`workspace-path${copy ? " workspace-path-copyable" : ""}`}
    >
      <span
        className="workspace-path-text"
        aria-label={t("shell.selectedContextPath")}
        title={full}
      >
        {display}
      </span>
      {copy && (
        <CopyPath
          key={owner ? contextRequestKey(owner) : JSON.stringify(["primary", project?.id, full])}
          onCopy={copy}
          onError={onError}
        />
      )}
    </div>
  );
}

function CopyPath({
  onCopy,
  onError,
}: {
  onCopy(): Promise<void>;
  onError(error: unknown): void;
}) {
  const [copied, setCopied] = useState(false);
  const [copying, setCopying] = useState(false);
  const alive = useRef(false);
  const inFlight = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  async function copy() {
    if (inFlight.current) return;
    inFlight.current = true;
    setCopying(true);
    setCopied(false);
    clearTimeout(timer.current);
    try {
      await onCopy();
      if (!alive.current) return;
      setCopied(true);
      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch (error) {
      if (alive.current) onError(error);
    } finally {
      inFlight.current = false;
      if (alive.current) setCopying(false);
    }
  }

  const label = t("overview.copyFullPath");
  return (
    <>
      <RunActionButton
        label={label}
        title={copied ? t("general.copied") : label}
        className={copied ? "workspace-path-copied" : ""}
        disabled={copying}
        aria-busy={copying}
        onClick={() => void copy()}
      >
        {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
      </RunActionButton>
      <span className="sr-only" role="status">
        {copied ? t("general.copied") : ""}
      </span>
    </>
  );
}
