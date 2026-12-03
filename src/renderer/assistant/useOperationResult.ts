import { useState } from "react";
import type { DesktopDiagnosticOperation } from "../../shared/desktop-diagnostics";
import type { ScopeRef } from "../../shared/context";
import type { FailureSource } from "./failure-evidence";

/** The callback belongs to the request's render, not the workspace active when
 * it settles. A successful result can use the same dialog without error help. */
export function useOperationResult(
  owner: ScopeRef,
  action: string,
  defaultOperation?: DesktopDiagnosticOperation,
) {
  const [value, setValue] = useState<{ text: string; source?: FailureSource }>({
    text: "",
  });
  function report(text: string, failed = true, diagnosticOperation = defaultOperation) {
    setValue({
      text,
      source:
        text && failed
          ? { owner, action, diagnosticOperation, occurrenceId: crypto.randomUUID() }
          : undefined,
    });
  }
  return [value.text, report, value.source] as const;
}
