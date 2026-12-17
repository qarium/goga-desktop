import { useEffect, useMemo, useRef, useState } from "react";
import type {
  AssistantAPI, AssistantClaudeCustomEffortCapabilities, AssistantClaudeCustomEffortQuery, AssistantConnection,
} from "../../shared/assistant";
import { claudeAuthTokenName } from "../../shared/assistant-environment";
import { isClaudeCustomModelId } from "../../shared/assistant-model-id";
import { isCustomServerUrl, type Form, type Variable } from "./connection-form-model";

export function useClaudeCustomEfforts(
  probe: AssistantAPI["getClaudeCustomEffortCapabilities"],
  form: Form | undefined, source: AssistantConnection | undefined, vars: readonly Variable[], owner: number,
): AssistantClaudeCustomEffortCapabilities | { status: "loading" } | undefined {
  const credential = vars.find(v => v.name === "ANTHROPIC_API_KEY");
  const saved = form?.mode === "claude-custom" && source?.auth === "claude-custom" &&
    form.endpoint.trim() === source.endpoint && form.model.trim() === source.model &&
    form.claudeCustomAuth === source.claudeCustomAuth && !credential?.value &&
    !vars.some(v => v.name === claudeAuthTokenName) &&
    (!source.envKeys.includes("ANTHROPIC_API_KEY") || credential?.stored) ? source : undefined;
  // Only the saved target can be queried; draft credentials never leave the form here.
  const target = useMemo((): AssistantClaudeCustomEffortQuery | undefined => {
    if (!probe || !saved || !isClaudeCustomModelId(saved.model) || !isCustomServerUrl(saved.endpoint)) return;
    const hostname = new URL(saved.endpoint).hostname;
    if (!hostname.includes(".") && !hostname.includes(":")) return;
    return {
      connectionId: saved.id, endpoint: saved.endpoint, model: saved.model,
      ...(saved.claudeCustomAuth && { claudeCustomAuth: saved.claudeCustomAuth }),
    };
  }, [owner, probe, saved]);
  const [request, setRequest] = useState<AssistantClaudeCustomEffortQuery>();
  const [result, setResult] = useState<{ request: AssistantClaudeCustomEffortQuery; caps: AssistantClaudeCustomEffortCapabilities }>();
  const opened = useRef(-1);
  useEffect(() => {
    if (opened.current === owner) return;
    opened.current = owner;
    setRequest(target);
  }, [owner, target]);
  useEffect(() => {
    if (!probe || !request || target !== request) return;
    let current = true;
    const finish = (caps: AssistantClaudeCustomEffortCapabilities) => {
      if (current) setResult({ request, caps });
    };
    void probe(request).then(finish, () => finish({ status: "failed", reason: "unavailable" }));
    return () => { current = false; };
  }, [probe, target, request]);

  if (!request || target !== request) return;
  return result?.request === request ? result.caps : { status: "loading" };
}
