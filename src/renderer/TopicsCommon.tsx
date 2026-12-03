import { retainedTopicConflict, type OpenTopicConflict } from "./topic-conflict-navigation";
import { FailureHelp } from "./assistant/FailureHelp";
import type { FailureSource } from "./assistant/failure-evidence";
import { PopupClose } from "./PopupClose";
import { t as tr } from "../shared/i18n";
import { useLocale } from "./useLocale";
import type { GitUpdateHandoffCandidate } from "../shared/git-update-handoff";
import type { ScopeRef } from "../shared/context";
import { documentScopeId } from "./settings-documents";
import { useViewActive } from "./RetainedViews";
import { useReadScope } from "./read-request";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type {
  TopicOperationPlan,
  TopicOperationRequest,
  TopicOperationResult,
} from "../shared/topics";
import "./Topics.css";
/** Remove only known card-read transport envelopes; retain the host's reason. */
export function topicError(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(
    /^Error invoking remote method 'goga:(?:read-request|read-topic-details|read-topic-board|prepare-topic-removal|execute-topic-removal|prepare-topic-clone-cleanup)': (?:Error: )?/,
    "",
  );
}
export function TopicModal({
  title,
  className = "",
  children,
  busy = false,
  closeLabel = tr("topics.closeCard"),
  onClose,
}: {
  title: string;
  className?: string;
  children: ReactNode;
  busy?: boolean;
  closeLabel?: string;
  onClose: () => void;
}) {
  useLocale();
  const active = useViewActive();
  const node = useRef<HTMLDialogElement>(null),
    id = useId();
  useEffect(() => {
    if (!active) return;
    const el = node.current!;
    const previous = document.activeElement as HTMLElement | null;
    el.showModal();
    return () => {
      el.close();
      previous?.focus();
    };
  }, [active]);
  return (
    <dialog
      ref={node}
      className={`topic-dialog ${className}`}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header>
        <h2 id={id}>{title}</h2>
        <PopupClose label={closeLabel} onClick={onClose} disabled={busy} />
      </header>
      {children}
    </dialog>
  );
}
export function TopicSwitch({
  children,
  checked,
  onChange,
  disabled = false,
}: {
  children: ReactNode;
  checked: boolean;
  onChange: () => void;
  disabled?: boolean;
}) {
  useLocale();
  return (
    <button
      type="button"
      role="switch"
      className="topic-switch"
      aria-checked={checked}
      onClick={onChange}
      disabled={disabled}
    >
      <span aria-hidden="true" />
      {children}
    </button>
  );
}
export function useTopicOperation(
  scope: string,
  onChanged: () => void,
  onBusy?: (busy: boolean) => void,
) {
  const [confirmation, setConfirmation] = useState<{ plan: TopicOperationPlan; source: FailureSource } | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [result, setResult] = useState<TopicOperationResult | null>(null),
    [failureSource, setFailureSource] = useState<FailureSource>();
  const plan = confirmation?.plan ?? null;
  const read = useReadScope(scope);
  const epoch = useRef(0),
    inFlight = useRef(false),
    callbacks = useRef({ onChanged, onBusy });
  callbacks.current = { onChanged, onBusy };
  useEffect(() => {
    epoch.current++;
    inFlight.current = false;
    setBusy(false);
    setConfirmation(null);
    setFailureSource(undefined);
    setError("");
    setResult(null);
    return () => {
      epoch.current++;
      callbacks.current.onBusy?.(false);
    };
  }, [scope]);
  function mark(value: boolean) {
    inFlight.current = value;
    setBusy(value);
    callbacks.current.onBusy?.(value);
  }
  async function prepare(request: TopicOperationRequest) {
    if (inFlight.current) return;
    const id = epoch.current;
    mark(true);
    setError("");
    setResult(null);
    setFailureSource(undefined);
    const source: FailureSource = {
      owner: request.context ?? request.projectId,
      action: tr("assistantErrors.board"),
      diagnosticOperation: `topic.${request.action}`,
      occurrenceId: crypto.randomUUID(),
    };
    try {
      const next = await read("prepareTopicOperation", request);
      if (next.projectId !== request.projectId || next.year !== request.year || next.action !== request.action)
        throw Error(tr("topics.confirmationBelongsToAnotherAction"));
      if (id === epoch.current) setConfirmation({ plan: next, source });
    } catch (e) {
      if (id === epoch.current) {
        setError(topicError(e));
        setFailureSource(source);
      }
    } finally {
      if (id === epoch.current) mark(false);
    }
  }
  async function execute(onSuccess?: () => void) {
    if (!confirmation || inFlight.current) return;
    const { plan } = confirmation;
    const source = { ...confirmation.source, action: plan.title, occurrenceId: crypto.randomUUID() };
    const id = epoch.current;
    mark(true);
    setError("");
    try {
      const next = await window.goga.executeTopicOperation(plan.token);
      if (id !== epoch.current) return;
      setConfirmation(null);
      if (next.projectId !== plan.projectId)
        throw Error(tr("topics.theResponseBelongsToAnotherProjectOrYear"));
      setResult(next);
      if (next.status !== "success") setFailureSource(source);
      if (next.status === "success") onSuccess?.();
      callbacks.current.onChanged();
    } catch (e) {
      if (id === epoch.current) {
        setConfirmation(null);
        setError(topicError(e));
        setFailureSource(source);
      }
    } finally {
      if (id === epoch.current) mark(false);
    }
  }
  return {
    plan,
    busy,
    error,
    result,
    failureSource,
    prepare,
    execute,
    cancel: () => {
      if (!inFlight.current) setConfirmation(null);
    },
  };
}
export function TopicConfirmation({
  operation,
  onSuccess,
}: {
  operation: ReturnType<typeof useTopicOperation>;
  onSuccess?: () => void;
}) {
  useLocale();
  const plan = operation.plan!;
  return (
    <section className="topic-confirm">
      <h3>{plan.title}</h3>
      <ul>
        {plan.details.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      <p className="hint">{tr("topics.confirmationIsValidForFiveMinutesProjectState")}</p>
      <div className="form-actions">
        <button
          type="button"
          autoFocus
          disabled={operation.busy}
          onClick={operation.cancel}
        >{tr("launch.cancel")}</button>
        <button
          type="button"
          className={plan.action === "delete" ? "danger" : "primary"}
          disabled={operation.busy}
          onClick={() => void operation.execute(onSuccess)}
        >
          {operation.busy
            ? tr("topics.working")
            : plan.action === "delete"
              ? tr("topics.deleteWithoutTrash")
              : tr("topics.confirm")}
        </button>
      </div>
    </section>
  );
}
export function TopicFeedback({
  operation,
  handoffScope,
  onHandoff, onConflict,
}: {
  operation: ReturnType<typeof useTopicOperation>;
  handoffScope?: ScopeRef;
  onHandoff?: (candidate: GitUpdateHandoffCandidate) => void;
  onConflict?: OpenTopicConflict;
}) {
  useLocale();
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (operation.error || operation.result)
      notice.current?.scrollIntoView?.({ block: "nearest" });
  }, [operation.error, operation.result]);
  if (!operation.error && !operation.result) return null;
  const candidate =
    operation.result?.status === "failed" ||
    operation.result?.status === "partial"
      ? operation.result.handoff
      : undefined;
  const conflict = retainedTopicConflict(handoffScope, operation.result);
  const eligible =
    !conflict && candidate &&
    handoffScope &&
    documentScopeId(candidate.scope) === documentScopeId(handoffScope);
  return (
    <div ref={notice} className="topic-feedback">
      {conflict && onConflict && <button type="button" onClick={()=>onConflict(conflict.scope)}>{tr("topics.openConflictChanges")}</button>}
      {eligible && onHandoff && (
        <button type="button" onClick={() => onHandoff(candidate!)}>{tr("topics.resolveConflictManually")}</button>
      )}
      {operation.error && (
        <p role="alert" className="error">
          {operation.error}{operation.failureSource && <FailureHelp {...operation.failureSource} error={operation.error}/> }
        </p>
      )}
      {operation.result && (
        <p
          role="status"
          className={
            operation.result.status === "success" ? "hint" : "topic-warning"
          }
        >
          {operation.result.message}{operation.result.status !== "success" && operation.failureSource &&
            <FailureHelp {...operation.failureSource} error={operation.result.message}/> }
        </p>
      )}
    </div>
  );
}
