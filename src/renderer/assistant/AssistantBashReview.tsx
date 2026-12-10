import { ChevronDown, Folder } from "lucide-react";
import { useId, useMemo, useState, type ReactNode } from "react";
import { t } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import "./assistant-bash-review.css";

const stockWorkdirPrefix = "Working directory: ";

/** Only interpret the canonical, host-authored framed Bash preview. Malformed
 * frames are shown whole by the caller; do not trim or reinterpret Bash. */
export function parseStockBashReview(detail: string) {
  if (!detail.startsWith(stockWorkdirPrefix)) return;
  const separator = detail.indexOf("\n\n", stockWorkdirPrefix.length);
  if (separator === -1) return;
  const [encoded, options, ...extra] = detail.slice(stockWorkdirPrefix.length, separator).split("\n");
  const command = detail.slice(separator + 2);
  try {
    const workdir: unknown = JSON.parse(encoded);
    if (extra.length || typeof workdir !== "string" || !workdir.trim() || JSON.stringify(workdir) !== encoded || !command.trim()) return;
    if (options === undefined) return { workdir, command };
    const prefix = "Shell options: ";
    if (!options.startsWith(prefix)) return;
    const values = JSON.parse(options.slice(prefix.length));
    if (!values || typeof values !== "object" || Array.isArray(values)) return;
    const {timeout, background} = values;
    if (timeout !== undefined && (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0)) return;
    if (background !== undefined && typeof background !== "boolean") return;
    const exact = {...(timeout !== undefined && {timeout:timeout as number}), ...(background !== undefined && {background:background as boolean})};
    if (!Object.keys(exact).length || prefix + JSON.stringify(exact) !== options) return;
    return { workdir, command, ...exact };
  } catch {
    // Older/unexpected detail is still available as a complete plain preview.
  }
}

function Disclosure({ expanded, controls, onToggle, children }: {
  expanded: boolean;
  controls: string;
  onToggle(): void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="assistant-bash-disclosure"
      aria-controls={controls}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {children}
      <ChevronDown size={14} aria-hidden="true" />
    </button>
  );
}

function WorkingDirectory({ workdir }: { workdir: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const segments = workdir.split("/");
  const shortPath = segments.filter(Boolean).length > 2 ? "…/" + segments.slice(-2).join("/") : workdir;
  return (
    <section className="assistant-bash-folder" aria-label={t("assistant.bashWorkingDirectory")}>
      <div className="assistant-bash-row">
        <div className="assistant-bash-folder-name">
          <Folder size={14} aria-hidden="true" />
          <div>
            <h4>{t("assistant.bashWorkingDirectory")}</h4>
            <code className="assistant-bash-short-path" dir="ltr">{shortPath}</code>
          </div>
        </div>
        <Disclosure expanded={open} controls={id} onToggle={() => setOpen(value => !value)}>
          {t(open ? "assistant.bashHidePath" : "assistant.bashFullPath")}
        </Disclosure>
      </div>
      <div className="assistant-bash-full-path" id={id} hidden={!open}>
        <code dir="ltr">{workdir}</code>
      </div>
    </section>
  );
}

export function AssistantBashReview({ command, workdir, timeout, background }: { command: string; workdir?: string; timeout?: number; background?: boolean }) {
  useLocale();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const { count, numbers } = useMemo(() => {
    const count = command.split("\n").length;
    return { count, numbers: Array.from({ length: count }, (_, index) => index + 1).join("\n") };
  }, [command]);
  return (
    <>
      {workdir !== undefined && <WorkingDirectory workdir={workdir} />}
      {(timeout !== undefined || background !== undefined) && <div className="assistant-bash-command-name">
        {timeout !== undefined && <span>{t("assistant.bashTimeoutMs", {value:timeout})}</span>}
        {background !== undefined && <span>{t(background ? "assistant.bashBackground" : "assistant.bashForeground")}</span>}
      </div>}
      <section className="assistant-bash-command">
        <header className="assistant-bash-row assistant-bash-command-header">
          <div className="assistant-bash-command-name">
            <h4>{t("assistant.bashCommand")}</h4>
            <span>{t("assistant.bashLineCount", { count })}</span>
          </div>
          {count > 6 && (
            <Disclosure expanded={expanded} controls={id} onToggle={() => setExpanded(value => !value)}>
              {t(expanded ? "assistant.bashCollapse" : "assistant.bashExpand")}
            </Disclosure>
          )}
        </header>
        <div
          id={id}
          className="assistant-bash-viewport"
          data-expanded={expanded}
          role="region"
          aria-label={t("assistant.bashCommandRegion")}
          tabIndex={0}
          dir="ltr"
        >
          <div className="assistant-bash-code">
            <pre className="assistant-bash-numbers" aria-hidden="true">{numbers}</pre>
            <pre className="assistant-bash-source"><code>{command}</code></pre>
          </div>
        </div>
      </section>
    </>
  );
}
