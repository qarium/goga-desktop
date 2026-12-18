import { useOperationResult } from "./assistant/useOperationResult";
import { FailureHelp } from "./assistant/FailureHelp";
import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ScopeRef } from "../shared/context";
import type { GitWorkspaceSnapshot } from "../shared/git-workspace";
import type { GitCommitPreview } from "../shared/git-commit";
import { documentScopeId } from "./settings-documents";
import { readWithSignal } from "./read-request";
import { TopicModal, topicError } from "./TopicsCommon";

/** Lives in the retained owner, not in the visibility-bound portal. */
export function useGitCommit(scope: ScopeRef, onCommitted: () => void) {
  const [paths, setPaths] = useState<string[]>([]);
  const selectionSnapshot = useRef<{
    branch: string;
    paths: Set<string>;
  } | null>(null);
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState<"prepare" | "execute" | null>(null);
  const [preview, setPreview] = useState<GitCommitPreview | null>(null);
  const [result, setResult, resultSource] = useOperationResult(scope, msg("assistantErrors.gitCommit"), "git.commit");
  const [uncertain, setUncertain] = useState(false);
  const alive = useRef(true);
  const flight = useRef(false);
  const read = useRef<AbortController | null>(null);
  const done = useRef(onCommitted);
  done.current = onCommitted;
  const owner = documentScopeId(scope);
  const selectionOwner = useRef({ owner, preview });
  selectionOwner.current = { owner, preview };
  const supported =
    typeof window.goga.prepareGitCommit === "function" &&
    typeof window.goga.executeGitCommit === "function";
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      read.current?.abort();
    };
  }, []);
  const toggle = (path: string) => {
    if (flight.current || preview) return;
    setPaths((current) =>
      current.includes(path)
        ? current.filter((p) => p !== path)
        : [...current, path],
    );
  };
  const prepare = async (snapshot: GitWorkspaceSnapshot) => {
    if (flight.current || uncertain) return;
    flight.current = true;
    setPending("prepare");
    setResult("");
    const controller = new AbortController();
    read.current = controller;
    try {
      const value = await readWithSignal(
        controller.signal,
        "prepareGitCommit",
        {
          scope,
          revision: snapshot.revision,
          paths: [...paths],
          message,
        },
      );
      if (!alive.current) return;
      if (documentScopeId(value.scope) !== owner)
        throw Error(msg("git.theConfirmationBelongsToAnotherContext"));
      setPreview(value);
    } catch (error) {
      if (alive.current && !controller.signal.aborted) setResult(topicError(error));
    } finally {
      flight.current = false;
      if (alive.current) setPending(null);
    }
  };
  const execute = async () => {
    if (flight.current || !preview) return;
    const submitted = preview;
    flight.current = true;
    setPreview(null);
    setPending("execute");
    try {
      // A write is never cancelled by navigation or a renderer-only timeout.
      // The host reports the actual outcome after its bounded Git process ends.
      const value = await window.goga.executeGitCommit(submitted.token);
      if (!alive.current) return;
      if (documentScopeId(value.scope) !== owner)
        throw Error(
          msg("git.theResultBelongsToAnotherContextCheckTheGitState"),
        );
      if (value.status === "committed" && value.indexPublished) {
        setPaths((current) =>
          current.filter((p) => !submitted.paths.includes(p)),
        );
        setMessage((current) => (current === submitted.message ? "" : current));
        done.current();
      }
      if (
        value.status !== "committed" ||
        !value.indexPublished ||
        value.recoveryPath
      ) {
        setUncertain(value.status !== "not-committed" || !!value.recoveryPath);
        setResult(
          [
            value.message,
            value.commit && msg("git.commit", { commit: String(value.commit) }),
            value.log,
            value.recoveryPath &&
              msg("git.recoveryFiles", { recoveryPath: String(value.recoveryPath) }),
          ]
            .filter(Boolean)
            .join("\n\n"),
        );
      }
    } catch (error) {
      if (alive.current) {
        setUncertain(true);
        setResult(
          msg("git.checkTheGitStateBeforeRetryingTheResponseDoesNot", { value1: String(topicError(error)) }),
        );
      }
    } finally {
      flight.current = false;
      if (alive.current) setPending(null);
    }
  };
  return {
    paths,
    message,
    setMessage,
    pending,
    preview,
    result, resultSource,
    uncertain,
    supported,
    toggle,
    toggleAll: (snapshot: GitWorkspaceSnapshot) => {
      if (
        !alive.current ||
        flight.current ||
        selectionOwner.current.preview ||
        selectionOwner.current.owner !== owner ||
        documentScopeId(snapshot.scope) !== owner ||
        snapshot.operation !== "none" ||
        snapshot.files.some((file) => file.kind === "conflict")
      )
        return;
      const eligible = snapshot.files
        .filter((file) => !file.submodule)
        .map((file) => file.path);
      setPaths((current) => {
        const selected = new Set(current);
        return eligible.every((path) => selected.has(path)) ? [] : eligible;
      });
    },
    initializeSelection: (snapshot: GitWorkspaceSnapshot) => {
      if (
        flight.current ||
        preview ||
        documentScopeId(snapshot.scope) !== owner ||
        snapshot.operation !== "none" ||
        snapshot.files.some((file) => file.kind === "conflict")
      )
        return;
      const branch = snapshot.branch ?? `HEAD:${snapshot.head ?? "unborn"}`;
      const eligible = snapshot.files
        .filter((file) => !file.submodule)
        .map((file) => file.path);
      const previous = selectionSnapshot.current;
      const sameBranch = previous?.branch === branch;
      selectionSnapshot.current = { branch, paths: new Set(eligible) };
      // Defaults apply to newly observed changes, not just the first visit.
      // Keep deliberate deselection until a path disappears or the branch changes.
      setPaths((current) => {
        const selected = new Set(current);
        return eligible.filter(
          (path) =>
            !sameBranch || !previous.paths.has(path) || selected.has(path),
        );
      });
    },
    prepare,
    execute,
    closePreview: () => setPreview(null),
    closeResult: () => setResult(""),
    removePaths: (removed: string[]) => {
      if (!flight.current && !preview)
        setPaths((current) =>
          current.filter((path) => !removed.includes(path)),
        );
    },
    manualRefresh: () => {
      if (!flight.current) setUncertain(false);
    },
  };
}
type CommitState = ReturnType<typeof useGitCommit>;
type CommitFormProps = {
  commit: CommitState;
  snapshot: GitWorkspaceSnapshot | null;
  disabled: boolean;
};

const MIN_MESSAGE_HEIGHT = 34;
const DEFAULT_MESSAGE_HEIGHT = 48;
const MIN_CHANGES_HEIGHT = 120;

export function GitCommitForm({ commit, snapshot, disabled }: CommitFormProps) {
  useLocale();
  const id = `git-message-${documentScopeId(snapshot?.scope ?? "pending")}`;
  const input = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<{ pointer: number; y: number; height: number } | null>(null);
  const [preferred, setPreferred] = useState(DEFAULT_MESSAGE_HEIGHT);
  const [maximum, setMaximum] = useState(DEFAULT_MESSAGE_HEIGHT);
  const height = Math.min(preferred, maximum);
  const resize = (next: number) =>
    setPreferred(Math.max(MIN_MESSAGE_HEIGHT, Math.min(maximum, Math.round(next))));

  useLayoutEffect(() => {
    const field = input.current;
    const footer = field?.closest(".git-workspace-footer");
    const workspace = footer?.closest<HTMLElement>(".git-workspace");
    const changes = workspace?.querySelector(".git-workspace-content");
    if (!field || !footer || !workspace || !changes) return;

    // Reserve space for the diff and the actual (possibly wrapped) action row.
    // Keep the preferred height when a dock or a smaller window limits it.
    const measure = () => {
      if (!workspace.clientHeight) return;
      const room = workspace.getBoundingClientRect().bottom -
        changes.getBoundingClientRect().top - workspace.scrollTop;
      const fixed = footer.getBoundingClientRect().height - field.getBoundingClientRect().height;
      setMaximum(Math.max(MIN_MESSAGE_HEIGHT, Math.floor(room - fixed - MIN_CHANGES_HEIGHT)));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(workspace);
    observer.observe(footer);
    observer.observe(changes);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="git-commit-form">
      <div
        className="git-commit-splitter panel-row-splitter"
        role="separator"
        tabIndex={0}
        aria-label={msg("git.commitPanelHeight")}
        aria-orientation="horizontal"
        aria-controls={id}
        aria-valuemin={MIN_MESSAGE_HEIGHT}
        aria-valuemax={maximum}
        aria-valuenow={height}
        onPointerDown={(event) => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.focus({ preventScroll: true });
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, y: event.clientY, height };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start?.pointer === event.pointerId)
            resize(start.height + start.y - event.clientY);
        }}
        onLostPointerCapture={() => { drag.current = null; }}
        onDoubleClick={() => setPreferred(DEFAULT_MESSAGE_HEIGHT)}
        onKeyDown={(event) => {
          const next = event.key === "ArrowUp" ? height + 16
            : event.key === "ArrowDown" ? height - 16
            : event.key === "Home" ? MIN_MESSAGE_HEIGHT
            : event.key === "End" ? maximum : null;
          if (next === null) return;
          event.preventDefault();
          resize(next);
        }}
      />
      <label htmlFor={id}>{msg("git.commitMessage")}</label>
      <textarea
        ref={input}
        id={id}
        style={{ height }}
        aria-label={msg("git.commitMessage")}
        rows={2}
        maxLength={10000}
        value={commit.message}
        disabled={disabled || !!commit.pending || !!commit.preview}
        onChange={(e) => commit.setMessage(e.target.value)}
        placeholder={msg("git.brieflyDescribeTheChanges")}
      />
      <p role={commit.pending ? "status" : undefined}>
        {commit.pending === "prepare"
          ? msg("git.checkingSelectedFiles")
          : commit.pending === "execute"
            ? msg("git.creatingLocalCommit")
            : commit.uncertain
              ? msg("git.refreshChangesAndCheckTheGitStateFirstThereWill")
              : msg("git.selectedFilesTheCommitIncludesCompleteFilesAndWillNot", { length: String(commit.paths.length) })}
      </p>
    </div>
  );
}

export function GitCommitAction({
  commit,
  snapshot,
  disabled,
  recoveryBlocked = false,
  visible,
}: CommitFormProps & {
  recoveryBlocked?: boolean;
  visible: boolean;
}) {
  useLocale();
  const blocked =
    disabled ||
    recoveryBlocked ||
    !!commit.pending ||
    !!commit.preview ||
    commit.uncertain ||
    !snapshot ||
    snapshot.operation !== "none" ||
    snapshot.files.some((f) => f.kind === "conflict");
  const available =
    !!snapshot &&
    commit.paths.every((p) => snapshot.files.some((f) => f.path === p));
  return (
    <>
      <button
        type="button"
        className="primary"
        disabled={
          blocked ||
          !available ||
          !commit.paths.length ||
          !commit.message.trim()
        }
        onClick={() => {
          if (snapshot) void commit.prepare(snapshot);
        }}
      >{msg("git.createCommit")}</button>
      {visible && commit.preview && (
        <TopicModal
          title={msg("git.confirmCommit")}
          closeLabel={msg("git.closeCommitConfirmation")}
          className="git-commit-modal"
          onClose={commit.closePreview}
        >
          <div className="git-commit-preview">
            <p>{msg("git.theCommitIncludesTheEntireCurrentContentsOfSelectedFiles")}</p>
            <dl>
              <dt>{msg("git.workingDirectory")}</dt>
              <dd>{commit.preview.root}</dd>
              <dt>{msg("git.branch2")}</dt>
              <dd>{commit.preview.branch ?? msg("git.detachedHEAD")}</dd>
              <dt>{msg("git.author")}</dt>
              <dd>{commit.preview.author}</dd>
              <dt>{msg("git.committer")}</dt>
              <dd>{commit.preview.committer}</dd>
              <dt>{msg("git.signing")}</dt>
              <dd>
                {commit.preview.signing ? msg("git.fromGitConfiguration") : msg("git.notConfigured")}
              </dd>
            </dl>
            <p>{msg("git.gitHooksWillNotRunNothingWillBePushedOr")}</p>
            <strong>{msg("git.commitFileSummary", { count: commit.preview.paths.length, deleted: commit.preview.deletedCount })}
            </strong>
            <ul>
              {commit.preview.paths.map((p) => (
                <li key={p}>
                  <code>{p}</code>
                </li>
              ))}
            </ul>
            <pre>{commit.preview.message}</pre>
            <button
              type="button"
              className="primary"
              disabled={disabled || recoveryBlocked || !!commit.pending}
              onClick={() => void commit.execute()}
            >{msg("git.createLocalCommit")}</button>
          </div>
        </TopicModal>
      )}
      {visible && commit.result && (
        <TopicModal
          title={msg("git.commitResult")}
          closeLabel={msg("git.closeCommitResult")}
          className="git-workspace-error"
          onClose={commit.closeResult}
        >
          <pre>{commit.result}</pre>
            {commit.resultSource && <FailureHelp {...commit.resultSource} error={commit.result}/>}
        </TopicModal>
      )}
    </>
  );
}
