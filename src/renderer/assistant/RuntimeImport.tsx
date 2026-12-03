import { useEffect, useRef, useState } from "react";
import type { AssistantAPI } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import "./RuntimeImport.css";
export function RuntimeImport({
  onInstalled,
  offerReinstall,
}: {
  onInstalled?: () => void;
  offerReinstall?: boolean;
} = {}) {
  const api = window.goga?.assistant;
  if (api?.privateClaudeRuntimeStatus && api.installPrivateClaude && api.cancelPrivateClaudeInstall) {
    return <RuntimeInstall
      inspect={api.privateClaudeRuntimeStatus}
      install={api.installPrivateClaude}
      cancel={api.cancelPrivateClaudeInstall}
      onInstalled={onInstalled}
      offerReinstall={offerReinstall}
    />;
  }
  return !offerReinstall && api?.importPrivateClaude ? <LegacyRuntimeImport action={api.importPrivateClaude} /> : null;
}

type RuntimeInstaller = Required<Pick<AssistantAPI,
  "privateClaudeRuntimeStatus" | "installPrivateClaude" | "cancelPrivateClaudeInstall">>;
type RuntimeStatus = Awaited<ReturnType<RuntimeInstaller["privateClaudeRuntimeStatus"]>>;

const pollDelayMs = 400;
const inProgress = (state: RuntimeStatus["state"]) =>
  state === "checking" || state === "downloading" || state === "verifying" || state === "installing";
const messages = {
  checking: "assistantRuntime.checking",
  downloading: "assistantRuntime.downloading",
  verifying: "assistantRuntime.verifying",
  installing: "assistantRuntime.installing",
  installed: "assistantRuntime.installed",
  unsupported: "assistantRuntime.unsupported",
  failed: "assistantRuntime.installFailed",
  cancelled: "assistantRuntime.installCancelled",
} as const;

function RuntimeInstall({ inspect, install, cancel, onInstalled, offerReinstall }: {
  inspect: RuntimeInstaller["privateClaudeRuntimeStatus"];
  install: RuntimeInstaller["installPrivateClaude"];
  cancel: RuntimeInstaller["cancelPrivateClaudeInstall"];
  onInstalled?: () => void;
  offerReinstall?: boolean;
}) {
  const locale = useLocale();
  const [status, setStatus] = useState<RuntimeStatus>({ state: "checking" });
  const [watch, setWatch] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  const alive = useRef(false);
  const count = useRef(0);
  const installingHere = useRef(false);
  const cancellingHere = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      ++count.current;
    };
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const observed = count.current;
    const current = () => active && count.current === observed;
    const poll = async (prior?: RuntimeStatus["state"]) => {
      if (!current()) return;
      let next: RuntimeStatus;
      try {
        next = await inspect();
      } catch {
        if (!current()) return;
        // A temporary status-read failure should not claim that a running download failed.
        if (installingHere.current || prior !== undefined) {
          timer = setTimeout(() => void poll(prior), pollDelayMs);
          return;
        }
        next = { state: "failed" };
      }
      if (!current()) return;
      if (inProgress(next.state) || !installingHere.current) setStatus(next);
      if (inProgress(next.state) || installingHere.current) {
        timer = setTimeout(() => void poll(next.state), pollDelayMs);
      } else {
        cancellingHere.current = false;
        setCancelling(false);
        setCancelFailed(false);
      }
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [inspect, watch]);

  const start = async () => {
    if (installingHere.current || inProgress(status.state) ||
        (status.state === "installed" && !offerReinstall) || status.state === "unsupported") return;
    installingHere.current = true;
    const request = ++count.current;
    setStatus({ state: "downloading" });
    setCancelling(false);
    setCancelFailed(false);
    setWatch((n) => n + 1);
    let state: "installed" | "cancelled" | "failed";
    try {
      state = await install();
    } catch {
      state = "failed";
    }
    if (!alive.current || count.current !== request) return;
    ++count.current;
    installingHere.current = false;
    cancellingHere.current = false;
    setCancelling(false);
    setCancelFailed(false);
    setStatus({ state });
    if (state === "installed") onInstalled?.();
  };

  const stop = async () => {
    if (cancellingHere.current || (status.state !== "downloading" && status.state !== "verifying")) return;
    cancellingHere.current = true;
    setCancelling(true);
    setCancelFailed(false);
    const request = count.current;
    try {
      await cancel();
      // Only the installer or the subsequent status read can report cancellation.
    } catch {
      if (!alive.current || count.current !== request) return;
      cancellingHere.current = false;
      setCancelling(false);
      setCancelFailed(true);
    }
  };

  const { state } = status;
  const { downloadedBytes, totalBytes } = state === "downloading" ? status : {};
  const progress = downloadedBytes !== undefined && totalBytes !== undefined &&
    Number.isSafeInteger(downloadedBytes) && Number.isSafeInteger(totalBytes) &&
    totalBytes > 0 && downloadedBytes >= 0 && downloadedBytes <= totalBytes
    ? { value: downloadedBytes, max: totalBytes } : undefined;
  const size = new Intl.NumberFormat(locale, {style:"unit", unit:"megabyte", maximumFractionDigits:1});
  const canCancel = state === "downloading" || state === "verifying";
  const upgrade = state === "installed" && offerReinstall;
  const canInstall = upgrade || state === "missing" || state === "cancelled" || state === "failed";
  return (
    <div className="assistant-runtime-import">
      {canInstall && (
        <>
          <small>{t("assistantRuntime.installSource")}</small>
          <button type="button" onClick={() => void start()}>
            {t(upgrade ? "assistantRuntime.installStandalone" :
              state === "failed" ? "assistantRuntime.retryInstall" : "assistantRuntime.install")}
          </button>
        </>
      )}
      {state !== "missing" && !upgrade && (
        <small role={state === "failed" ? "alert" : "status"}>
          {t(cancelling && canCancel ? "assistantRuntime.cancelling" : messages[state])}
        </small>
      )}
      {state === "downloading" && (
        <>
          <progress aria-label={t("assistantRuntime.downloadProgress")} {...progress} />
          {progress && <small className="assistant-runtime-bytes">
            {t("assistantRuntime.downloadBytes", {
              downloaded: size.format(progress.value / 1_000_000),
              total: size.format(progress.max / 1_000_000),
            })}
          </small>}
        </>
      )}
      {canCancel && (
        <button type="button" disabled={cancelling} onClick={() => void stop()}>
          {t("assistantRuntime.cancelInstall")}
        </button>
      )}
      {cancelFailed && canCancel && <small role="alert">{t("assistantRuntime.cancelFailed")}</small>}
    </div>
  );
}

function LegacyRuntimeImport({ action }: { action: NonNullable<AssistantAPI["importPrivateClaude"]> }) {
  const [state, set] = useState<"idle" | "busy" | "done" | "error">("idle");
  useLocale();
  return (
    <div className="assistant-runtime-import">
      <button
        type="button"
        disabled={state === "busy"}
        onClick={async () => {
          if (state === "busy") return;
          set("busy");
          try {
            const result = await action();
            set(result === "installed" ? "done" : "idle");
          } catch {
            set("error");
          }
        }}
      >
        {t("assistantRuntime.import")}
      </button>
      <small>{t("assistantRuntime.preparation")}</small>
      {state !== "idle" && (
        <small role={state === "error" ? "alert" : "status"}>
          {t(
            state === "busy"
              ? "assistantRuntime.busy"
              : state === "done"
                ? "assistantRuntime.success"
                : "assistantRuntime.invalid",
          )}
        </small>
      )}
    </div>
  );
}
