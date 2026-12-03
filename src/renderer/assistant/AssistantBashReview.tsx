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
  const encoded = detail.slice(stockWorkdirPrefix.length, separator);
  const command = detail.slice(separator + 2);
  try {
    const workdir: unknown = JSON.parse(encoded);
    if (typeof workdir === "string" && workdir.trim() && JSON.stringify(workdir) === encoded && command.trim())
      return { workdir, command };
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

export function AssistantBashReview({ command, workdir }: { command: string; workdir?: string }) {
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
