import { t } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { flushSync } from "react-dom";
import { LoadingState } from "./LoadingBoundary";
import { RetainedViews, useViewActive } from "./RetainedViews";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { ScopeRef } from "../shared/context";
import type { DesktopDiagnosticOperation } from "../shared/desktop-diagnostics";
import {
  TERMINAL_SELECTION_STALE,
  type TerminalCatalogChange,
} from "../shared/terminal-catalog";
import { terminalContextKey, type TerminalTab } from "../shared/terminal";
import type {
  TerminalAPI,
  TerminalConfirmation,
  TerminalSessionInfo,
  TerminalWorkspaceSnapshot,
} from "../shared/terminal-control";
import { TerminalSurface } from "./TerminalSurface";
import "./TerminalWorkspace.css";
import { TerminalDockToggle, TerminalPinButton, useTerminalDock } from "./TerminalDock";
import { ToolbarActions } from "./ToolbarActions";
import { preparationErrorMessage } from "./preparation-error";
import { AssistantIcon } from "./assistant/AssistantContext";
import { FailureHelp } from "./assistant/FailureHelp";
import { terminalAssistantSource } from "./assistant/terminal-source";
import { TerminalTabs, terminalArea } from "./TerminalTabs";
import "./ProjectContent.css";
// Presentation-only cache. Every native show and background open remains host-authorized.
// It contains no screen output or process ownership, and disappears on UI reload.
const workspaceCache = new WeakMap<
  TerminalAPI,
  Map<
    string,
    { state: TerminalWorkspaceSnapshot; session?: TerminalSessionInfo }
  >
>();
const ownerKey = (scope: ScopeRef) => {
  if (typeof scope === "string")
    return terminalContextKey({ kind: "primary", projectId: scope });
  const { revision: _, ...identity } = scope;
  return terminalContextKey({ kind: "topic", ...identity });
};
interface Props {
  api: TerminalAPI;
  scope: ScopeRef;
  blocked?: string;
  obscured?: boolean;
  suspendOpen?: boolean;
  onPresetSettings?: () => void;
  onConfirmationChange?: (open: boolean) => void;
  focusRequest?: {pending: boolean};
}
type PendingConfirmation = TerminalConfirmation & { closingTabId?: string };
const errorText = (error: unknown) =>
  error instanceof Error
    ? preparationErrorMessage(error)
    : t("general.terminalOperationFailed");
// A folded output is detached but retained. Subscribe inside its outlet so
// the native presentation is released even while its last React props are cached.
function VisibleTerminalSurface(props: ComponentProps<typeof TerminalSurface>) {
  const active = useViewActive();
  return <TerminalSurface {...props} visible={active}/>;
}
export function TerminalWorkspace(props: Props) {
  const dock = useTerminalDock();
  const scope = useMemo(() => props.scope, [JSON.stringify(props.scope)]);
  if (props.blocked)
    return (
      <section className="terminal-workspace project-content">
        <div className="terminal-workspace-toolbar">
          {dock?.mode === "pinned" ? (
            <div className="terminal-dock-actions">
              <ToolbarActions pin={<TerminalPinButton />} collapse={<TerminalDockToggle />} />
            </div>
          ) : <TerminalPinButton />}
        </div>
        <p id={dock?.bodyId} hidden={dock?.mode === "pinned" && dock.collapsed} role="alert">{props.blocked}</p>
      </section>
    );
  return <Workspace key={ownerKey(scope)} {...props} scope={scope} />;
}
function Workspace({
  api,
  scope,
  obscured,
  suspendOpen,
  onPresetSettings,
  onConfirmationChange,
  focusRequest,
}: Props) {
  useLocale();
  const dock = useTerminalDock();
  const pinned = dock?.mode === "pinned";
  const ownerActive = useViewActive();
  const folded = pinned && dock.collapsed;
  const viewActive = ownerActive && !folded;
  const ownerActiveRef = useRef(ownerActive); ownerActiveRef.current = ownerActive;
  const deferredOpen = useRef(false);
  const [openResume, resumeOpen] = useState(0);
  const activeRef = useRef(viewActive);
  activeRef.current = viewActive;
  const needsRead = useRef(false);
  // Ensure a visible tab only on entry, never on close/metadata notifications.
  const ensureOnEntry = useRef(true);
  const wasActive = useRef(viewActive);
  const metadataRead = useRef<Promise<void> | undefined>(undefined);
  const metadataFailed = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const cacheKey = ownerKey(scope);
  const saved = workspaceCache.get(api)?.get(cacheKey);
  const [state, setState] = useState<TerminalWorkspaceSnapshot | undefined>(
    saved?.state,
  );
  const [openedSession, setSession] = useState<TerminalSessionInfo | undefined>(
    saved?.session,
  );
  const [enteringEmpty, setEnteringEmpty] = useState(!saved?.state.tabs.length);
  const [validated, setValidated] = useState(false);
  const [failure, setFailure] = useState<{ message: string; occurrenceId: string; operation?: DesktopDiagnosticOperation }>();
  const error = failure?.message ?? "";
  function setError(message: string, operation?: DesktopDiagnosticOperation) {
    setFailure(message ? { message, operation, occurrenceId: crypto.randomUUID() } : undefined);
  }
  const [presentationFailed, setPresentationFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [closingTabId, setClosingTabId] = useState<string>();
  const closingTarget = useRef<string | undefined>(undefined);
  const [presetCreating, setPresetCreating] = useState(false);
  const [opening, setOpening] = useState(false);
  const [confirmation, setConfirmation] = useState<PendingConfirmation>();
  // An action can finish after the user folds the dock. Reveal its question or
  // error once, for this owner only; passive catalog reads must not open a dock.
  const actionNotice = confirmation?.token ?? (failure?.operation && [
    "terminal.close", "terminal.restart", "terminal.tab.save", "terminal.preset.run", "terminal.menu.open",
  ].includes(failure.operation) ? failure.occurrenceId : undefined);
  const lastNotice = useRef(actionNotice);
  useLayoutEffect(() => {
    const arrived = actionNotice !== lastNotice.current;
    lastNotice.current = actionNotice;
    if (arrived && actionNotice && folded && ownerActive) dock.revealOutput();
  }, [actionNotice, folded, ownerActive, dock]);
  const confirmationVisible = viewActive && !!confirmation;
  useLayoutEffect(() => {
    if (!confirmationVisible || !onConfirmationChange) return;
    onConfirmationChange(true);
    return () => onConfirmationChange(false);
  }, [confirmationVisible, onConfirmationChange]);
  const live = useRef(true),
    reload = useRef<() => Promise<void>>(async () => {});
  const flight = useRef(false),
    ticket = useRef<TerminalConfirmation | undefined>(undefined);
  const [optimisticId, setOptimisticId] = useState<string | null>(null);
  const snapshot = useRef(state);
  const queuedSelection = useRef<string | null>(null);
  const selectionTask = useRef<Promise<boolean> | null>(null);
  const selectedId = optimisticId ?? state?.selectedId;
  const closingSelected =
    closingTabId !== undefined && closingTabId === selectedId;
  const selected = state?.tabs.find((tab) => tab.id === selectedId);
  const session =
    state?.sessions.find((s) => s.tabId === selectedId) ??
    (openedSession?.tabId === selectedId ? openedSession : undefined);
  useEffect(() => {
    // A failed screen cannot poison another tab or a refreshed generation.
    // Metadata revision changes alone deliberately do not reset a real failure.
    if (presentationFailed) {
      setPresentationFailed(false);
      setError("");
    }
  }, [session?.sessionId, session?.generation]);
  useEffect(() => {
    if (!state) return;
    let cache = workspaceCache.get(api);
    if (!cache) workspaceCache.set(api, (cache = new Map()));
    cache.delete(cacheKey);
    cache.set(cacheKey, {
      state,
      session: session?.tabId === state.selectedId ? session : undefined,
    });
    while (cache.size > 32) cache.delete(cache.keys().next().value!);
  }, [api, cacheKey, state, session]);

  useEffect(() => {
    live.current = true;
    let effectCurrent = true;
    let reading: Promise<void> | undefined,
      again = false;
    const read = (): Promise<void> => {
      if (reading) {
        again = true;
        return reading;
      }
      setRefreshing(true);
      const task = async () => {
        do {
          again = false;
          needsRead.current = false;
          let operation: DesktopDiagnosticOperation = "terminal.catalog.read";
          try {
            let next = await api.request({ kind: "read", scope });
            if (!effectCurrent || !live.current) return;
            const ensure = activeRef.current && ensureOnEntry.current;
            if (ensure) ensureOnEntry.current = false;
            if (ensure && next.tabs.length === 0) {
              operation = "terminal.tab.save";
              await api.request({
                kind: "initialize",
                scope,
                revision: next.revision,
              });
              if (!effectCurrent || !live.current) return;
              operation = "terminal.catalog.read";
              next = await api.request({ kind: "read", scope });
            }
            if (!effectCurrent || !live.current) return;
            if (metadataFailed.current) setError("");
            metadataFailed.current = false;
            snapshot.current = next;
            setState(next);
            setValidated(true);
            const current = next.sessions.find(
              (s) => s.tabId === next.selectedId,
            );
            setSession(current?.state === "starting" ? undefined : current);
          } catch (e) {
            if (!effectCurrent) return;
            if (activeRef.current) ensureOnEntry.current = false;
            metadataFailed.current = true;
            needsRead.current = true;
            if (effectCurrent && live.current) setError(errorText(e), operation);
          }
        } while (again && effectCurrent && live.current && ownerActiveRef.current);
        if (again) needsRead.current = true;
      };
      reading = task().finally(() => {
        if (!effectCurrent) return;
        reading = undefined;
        metadataRead.current = undefined;
        if (live.current) {
          setRefreshing(false);
          setEnteringEmpty(false);
        }
      });
      metadataRead.current = reading;
      return reading;
    };
    reload.current = read;
    const off = api.onChanged((change) => {
      // The selecting workspace receives the authoritative revision in its
      // response. All other retained owners must invalidate the shared revision.
      if (
        change &&
        JSON.stringify(change.selectionScope) === JSON.stringify(scope)
      )
        return;
      if (ownerActiveRef.current) void read();
      else needsRead.current = true;
    });
    void read();
    return () => {
      effectCurrent = false;
      live.current = false;
      off();
      if (ticket.current)
        void api
          .request({ kind: "cancel", token: ticket.current.token })
          .catch(() => {});
    };
  }, [api, scope]);
  useLayoutEffect(() => {
    const entered = viewActive && !wasActive.current;
    wasActive.current = viewActive;
    if (!entered) return;
    if (deferredOpen.current) {
      deferredOpen.current = false;
      resumeOpen(epoch => epoch + 1);
    }
    ensureOnEntry.current = true;
    const empty = !snapshot.current?.tabs.length;
    if (empty) setEnteringEmpty(true);
    // Warm, nonempty contexts keep their live screen with no extra request.
    if (empty || needsRead.current) void reload.current();
    else ensureOnEntry.current = false;
  }, [viewActive]);
  useLayoutEffect(() => {
    if (folded && ownerActive && needsRead.current) void reload.current();
  }, [folded, ownerActive]);
  useEffect(() => {
    // Existing sessions already own a live screen. Selecting one is presentation,
    // never a request to reopen it. New sessions wait for durable selection.
    if (
      suspendOpen ||
      restarting ||
      (closingTarget.current !== undefined &&
        closingTarget.current === selected?.id) ||
      !validated ||
      optimisticId !== null ||
      (session && session.state !== "starting")
    )
      return;
    let current = true;
    if (selected && state) {
      // Admission only: hiding a screen must not cancel and replay a pending open.
      if (!activeRef.current) { deferredOpen.current = true; return; }
      deferredOpen.current = false;
      setOpening(true);
      void api
        .request({
          kind: "open",
          scope,
          revision: state.revision,
          tabId: selected.id,
        })
        .then((value) => {
          if (current && live.current) setSession(value);
        })
        .catch((e) => {
          if (current && live.current) setError(errorText(e), "terminal.start");
        })
        .finally(() => {
          if (current && live.current) setOpening(false);
        });
    }
    return () => {
      current = false;
      setOpening(false);
    };
    // A registry rename/order notification is not permission to retry a failed spawn.
  }, [
    api,
    scope,
    selected?.id,
    validated,
    optimisticId,
    restarting,
    suspendOpen,
    openResume,
  ]);
  async function action(
    work: () => Promise<void>,
    operation?: DesktopDiagnosticOperation,
    backgroundSelection = false,
  ) {
    // Persistence is serialized, but it must not disable/fade the visible controls.
    // Explicit actions wait for the selection revision, not the terminal screen.
    if (!backgroundSelection && selectionTask.current) {
      if (!(await selectionTask.current) || !live.current) return false;
    }
    if (flight.current) return false;
    flight.current = true;
    if (!backgroundSelection) setBusy(true);
    try {
      if (metadataRead.current) await metadataRead.current;
      if (!live.current || metadataFailed.current) return false;
      if (!presentationFailed) setError("");
      await work();
      return true;
    } catch (e) {
      if (live.current) setError(errorText(e), operation);
      return false;
    } finally {
      flight.current = false;
      if (live.current && !backgroundSelection) setBusy(false);
    }
  }
  const target = () => {
    if (!state || !selected) throw Error(t("general.selectATerminal"));
    return { scope, revision: snapshot.current!.revision, tabId: selected.id };
  };
  function selectTab(tabId: string): Promise<boolean> {
    if (!snapshot.current?.tabs.some((tab) => tab.id === tabId))
      return Promise.resolve(false);
    if (flight.current && !selectionTask.current) return Promise.resolve(false);
    // Selection persistence is background metadata, not a screen/input lifecycle.
    queuedSelection.current = tabId;
    setOptimisticId(tabId);
    if (selectionTask.current) return selectionTask.current;
    let persisted = false;
    const task = action(async () => {
      while (queuedSelection.current && live.current) {
        const id = queuedSelection.current;
        queuedSelection.current = null;
        const persist = async () => {
          for (let attempt = 0; ; attempt++) {
            try {
              return await api.request({
                kind: "select",
                scope,
                revision: snapshot.current!.revision,
                tabId: id,
              });
            } catch (error) {
              if (
                attempt >= 2 ||
                !errorText(error).includes(TERMINAL_SELECTION_STALE)
              )
                throw error;
              // Retry only this harmless preference, never a process/file action.
              // The fresh owner-filtered snapshot and the next host CAS remain mandatory.
              const fresh = await api.request({ kind: "read", scope });
              if (!live.current) throw error;
              snapshot.current = fresh;
            }
          }
        };
        const catalog = await persist();
        if (live.current && snapshot.current) {
          const next = { ...catalog, sessions: snapshot.current.sessions };
          snapshot.current = next;
          setState(next);
        }
      }
    }, "terminal.tab.select", true)
      .then((ok) => {
        persisted = ok;
        return ok;
      })
      .finally(() => {
        queuedSelection.current = null;
        selectionTask.current = null;
        if (live.current && persisted) setOptimisticId(null);
      });
    selectionTask.current = task;
    return task;
  }
  async function change(value: TerminalCatalogChange) {
    if (value.kind === "select") return selectTab(value.tabId);
    const capturedRevision = snapshot.current?.revision;
    const pendingSelection = selectionTask.current || metadataRead.current;
    return action(async () => {
      if (value.kind === "create-from-preset") setPresetCreating(true);
      try {
        // Rebase only the selection we deliberately waited for. Never rebase an
        // already stale menu/editor capture or bypass the host's revision check.
        await api.request(
          pendingSelection && value.revision === capturedRevision
            ? { ...value, revision: snapshot.current!.revision }
            : value,
        );
        if (live.current) await reload.current();
      } finally {
        if (value.kind === "create-from-preset" && live.current)
          setPresetCreating(false);
      }
    }, value.kind === "create-from-preset" ? "terminal.preset.run" : "terminal.tab.save");
  }
  async function complete(preview: PendingConfirmation) {
    const restartingSession = preview.kind === "refresh";
    const closingTab = preview.kind === "tab";
    let reconciled = false;
    // Remove the old native presentation before its generation is retired.
    // Closing the dialog must not briefly remount that screen during confirm.
    flushSync(() => {
      if (restartingSession) setRestarting(true);
      if (closingTab) {
        // Closing is an admission guard, never a reason to retry a failed open.
        closingTarget.current = preview.closingTabId;
        setClosingTabId(preview.closingTabId);
      }
      setConfirmation(undefined);
    });
    ticket.current = undefined;
    try {
      const result = await api.request({
        kind: "confirm",
        token: preview.token,
        confirmed: preview.requiresConfirmation,
      });
      if (!live.current) return;
      if (result.session) setSession(result.session);
      await reload.current();
      reconciled = true;
      if (result.status !== "success")
        throw Error(
          result.message ?? t("general.someProcessesAreStillRunningTheTabHasBeen"),
        );
    } catch (error) {
      // A rejected IPC may have already stopped/removed the session. Reconcile
      // before presenting it again, but keep the original close error visible.
      if (live.current && closingTab && !reconciled) await reload.current();
      // A rejected restart may already have retired the old generation.
      // Keep its screen hidden rather than producing a second presentation error.
      if (live.current && restartingSession) setPresentationFailed(true);
      throw error;
    } finally {
      if (live.current && restartingSession) {
        if (metadataFailed.current) setPresentationFailed(true);
        setRestarting(false);
      }
      if (live.current && closingTab) {
        if (metadataFailed.current && preview.closingTabId === selectedId)
          setPresentationFailed(true);
        closingTarget.current = undefined;
        setClosingTabId(undefined);
      }
    }
  }
  async function prepare(tabId?: string) {
    await action(async () => {
      if (!state) return;
      const result = tabId
        ? await api.request({
            kind: "prepare-close",
            scope,
            revision: snapshot.current!.revision,
            tabId,
          })
        : await api.request({
            kind: "prepare-refresh",
            ...target(),
            ref: {
              sessionId: session!.sessionId,
              generation: session!.generation,
            },
          });
      const preview: PendingConfirmation = { ...result, closingTabId: tabId };
      if (!live.current) {
        await api.request({ kind: "cancel", token: preview.token });
        return;
      }
      if (!preview.requiresConfirmation) {
        await complete(preview);
        return;
      }
      ticket.current = preview;
      setConfirmation(preview);
    }, tabId ? "terminal.close" : "terminal.restart");
  }
  const usable = session && selected && session.tabId === selected.id;
  const startupMessage = usable ? session.startupMessage : undefined;
  const hidden =
    restarting ||
    closingSelected ||
    !!confirmation ||
    presentationFailed ||
    (!validated && !!error) ||
    obscured;
  const snapshotKey=JSON.stringify([cacheKey,selected?.id,state?.revision,session?.sessionId,session?.generation]);
  const currentSnapshot=useRef<string|null>(null);
  // Folding hides the terminal surface, not the active owner's session toolbar.
  currentSnapshot.current=ownerActive&&!hidden&&validated&&!busy&&selectedId===state?.selectedId?snapshotKey:null;
  return (
    <section
      className="terminal-workspace project-content"
      aria-label={t("general.projectTerminals")}
    >
      {!pinned && <h2 className="terminal-heading">{t("general.terminal")}</h2>}
      <div className="terminal-workspace-toolbar"
        onClickCapture={event => {
          if (folded && event.target instanceof Element && event.target.closest(".terminal-tabs button, .terminal-add-split button"))
            dock.revealOutput();
        }}
        onContextMenuCapture={event => {
          if (folded && event.target instanceof Element && event.target.closest('[role="tab"]')) dock.revealOutput();
        }}
        onKeyDownCapture={event => {
          if (folded && ["F2","ContextMenu","F10"].includes(event.key) && event.target instanceof Element && event.target.closest('[role="tab"]')) dock.revealOutput();
        }}>
      <TerminalTabs
        scope={scope}
        state={state && { ...state, selectedId: selectedId ?? null }}
        busy={busy}
        locked={!!confirmation}
        refreshDisabled={!usable}
        assistantAction={<AssistantIcon owner={scope} intent="terminal.question" label={t("assistantPlaces.terminal")}
          className="terminal-icon-button" disabled={!usable||!currentSnapshot.current||session?.screen==="lost"}
          prepare={async()=>{
            if(!state||!session||!selected||snapshotKey!==currentSnapshot.current)throw Error(t("assistantPlaces.scopeError"));
            const raw=await api.request({kind:"excerpt",scope,revision:state.revision,tabId:selected.id,ref:{sessionId:session.sessionId,generation:session.generation},...(folded && {folded:true as const})});
            if(!live.current||snapshotKey!==currentSnapshot.current)throw Error(t("assistantPlaces.scopeError"));
            const source=terminalAssistantSource(selected.name,raw);
            if(!source)throw Error(t("assistantPlaces.selectOutput"));
            return {...source,suggestion:t("assistantPlaces.terminalHint")};
          }}/>}
        onChange={change}
        onPresetSettings={onPresetSettings}
        onClose={(id) => void prepare(id)}
        onRefresh={() => { if (folded) dock.revealOutput(); void prepare(); }}
        onError={message => setError(message, "terminal.menu.open")}
      />
      </div>
      <div className="terminal-workspace-output" id={dock?.bodyId} hidden={folded}>
      <RetainedViews activeKey={folded ? null : "output"}>
      <>{presetCreating && (
        <p className="terminal-preset-progress" role="status">{t("general.openingATabFromAPreset")}</p>
      )}
      {startupMessage && (
        <p className="terminal-error" role="alert">
          {startupMessage}<FailureHelp owner={scope} action={selected?.name??t("general.terminal")} error={startupMessage} diagnosticOperation="terminal.start"
            occurrenceId={session && `terminal:${session.sessionId}:${session.generation}:startup`}/>
        </p>
      )}
      {!startupMessage && session?.presetStatus === "pending" && (
        <p className="terminal-preset-progress" role="status">{t("general.waitingForTheShellBeforeRunningThePresetCommand")}</p>
      )}
      {!startupMessage && session?.presetStatus === "unconfirmed" && (
        <p className="terminal-preset-progress" role="alert">{t("general.couldNotConfirmExecutionOfThePresetCommandCheck")}<FailureHelp owner={scope} action={selected?.name??t("general.terminal")} error={t("general.couldNotConfirmExecutionOfThePresetCommandCheck")} diagnosticOperation="terminal.preset.run"/></p>
      )}
      {!startupMessage && session?.presetStatus === "cancelled" && (
        <p className="terminal-preset-progress" role="status">{t("general.presetCommandCanceled")}</p>
      )}
      {error && (
        <div role="alert" className="terminal-error">
          {error}<FailureHelp owner={scope} action={selected?.name??t("general.terminal")} error={error} diagnosticOperation={failure?.operation} occurrenceId={failure?.occurrenceId}/>
          <button
            type="button"
            aria-label={t("general.dismissError")}
            onClick={() => {
              setError("");
              setPresentationFailed(false);
            }}
          >
            ×
          </button>
        </div>
      )}

      {state && !state.tabs.length && !enteringEmpty && (
        <div className="terminal-empty">
          <h3>{t("general.noOpenTerminals")}</h3>
          <p>{t("general.chooseToOpenATerminalInTheCurrentContext")}</p>
        </div>
      )}
      {!error &&
        (restarting ||
          closingSelected ||
          (!state && refreshing) ||
          enteringEmpty ||
          opening) && (
          <div className="terminal-session-loading">
            <LoadingState
              label={
                restarting
                  ? t("general.restartingTerminal")
                  : closingSelected
                    ? t("general.closingTerminal")
                    : t("general.openingTerminal")
              }
            />
          </div>
        )}
      {usable &&
        !startupMessage &&
        !hidden &&
        session.screen !== "lost" &&
        (session.state === "running" || session.state === "exited") && (
          <VisibleTerminalSurface
            api={api}
            enabled={
              validated &&
              !refreshing &&
              !needsRead.current &&
              optimisticId === null
            }
            preserveFocus={pinned}
            focusRequest={viewActive ? focusRequest : undefined}
            scope={scope}
            revision={state!.revision}
            tabId={selected.id}
            session={session}
            onError={(message) => {
              setPresentationFailed(true);
              setError(message, "terminal.screen.present");
            }}
          />
        )}
      {confirmation && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t("general.endTerminalProcesses")}
          className="terminal-confirmation"
        >
          <h3>
            {confirmation.kind === "tab"
              ? t("general.closeTerminal2")
              : t("general.restartSession2")}
          </h3>
          <p>{t("general.commandsAreRunningInTheFollowingContextsTheyWill")}</p>
          <ul>
            {confirmation.sessions.map((s) => (
              <li key={`${s.sessionId}:${s.generation}`}>
                {s.context.kind === "primary" ? t("general.noTopic") : s.context.topic}{" "}{t("general.commands")} {s.jobCount}
              </li>
            ))}
          </ul>
          <div className="form-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  const token = confirmation.token;
                  ticket.current = undefined;
                  setConfirmation(undefined);
                  await api.request({ kind: "cancel", token });
                })
              }
            >{t("general.cancel")}</button>
            <button
              type="button"
              disabled={busy}
              className="danger"
              onClick={() => void action(() => complete(confirmation),
                confirmation.kind === "tab" ? "terminal.close" : "terminal.restart")}
            >
              {confirmation.kind === "tab"
                ? t("general.endAndClose")
                : t("general.endAndRestart")}
            </button>
          </div>
        </div>
      )}
      <div className={`terminal-footer${error || startupMessage || session?.screen === "lost" || session?.state === "exited" ? " terminal-footer--attention" : ""}`}>
        <span>
          {selected ? terminalArea(selected) : t("general.noOpenTerminals")}
        </span>
        {selected && (
          <>
            {" "}
            <span className="terminal-status" role="status">
              {startupMessage
                ? t("general.shellNotStarted")
                : error
                  ? t("general.sessionUnavailable")
                  : !usable
                    ? t("general.openingTerminal2")
                    : session.screen === "lost"
                      ? t("general.screenUnavailableRestartTheSession")
                      : session.state === "exited"
                        ? t("general.sessionEnded", { value1: session.exitCode === undefined ? "" : t("general.code", {exitCode:session.exitCode}) })
                        : session.state === "running"
                          ? t("general.sessionOpen")
                          : t("general.pleaseWait")}
            </span>
          </>
        )}
      </div></>
      </RetainedViews>
      </div>
    </section>
  );
}
