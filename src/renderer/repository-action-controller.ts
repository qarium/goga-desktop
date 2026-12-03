import { t as msg } from "../shared/i18n";
import { useSyncExternalStore } from "react";
import type { ScopeRef } from "../shared/context";
import type { DesktopAPI } from "../shared/bridge";
import type {
  RepositoryActionRequest,
  RepositoryActionResult,
} from "../shared/repository-actions";

export interface RepositoryActionFailure {
  /** Unique even when two independent attempts return identical text. */
  attemptId: string;
  target?: RepositoryActionRequest["propagation"];
  label: string;
  scope: ScopeRef;
  result: RepositoryActionResult;
}
interface Snapshot {
  revision: number;
  projectRevisions: ReadonlyMap<string, number>;
  busy: ReadonlyMap<
    string,
    {
      projectId: string;
      action: RepositoryActionRequest["action"];
      label: string;
    }
  >;
  failures: RepositoryActionFailure[];
}
export function repositoryActionKey(
  request: Pick<RepositoryActionRequest, "projectId" | "context">,
) {
  return JSON.stringify([request.projectId, request.context ?? null]);
}
/** Writes outlive their buttons. The captured owner, never the current selector,
 * labels the completion; closing the selector cannot swallow an operation error. */
class RepositoryActionController {
  private state: Snapshot = { busy: new Map(), failures: [], revision: 0, projectRevisions: new Map() };
  private listeners = new Set<() => void>();
  constructor(private api: DesktopAPI) {}
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private update(next: Snapshot) {
    this.state = next;
    this.listeners.forEach((listener) => listener());
  }
  close = (attemptId: string) => {
    const failures = this.state.failures.filter(f => f.attemptId !== attemptId);
    if (failures.length !== this.state.failures.length) this.update({ ...this.state, failures });
  };
  run = async (input: RepositoryActionRequest, label: string) => {
    const request = structuredClone(input);
    const key = repositoryActionKey(request);
    if (this.state.busy.has(key)) return;
    const attemptId = crypto.randomUUID();
    this.update({
      ...this.state,
      busy: new Map(this.state.busy).set(key, {
        projectId: request.projectId,
        action: request.action,
        label,
      }),
    });
    try {
      const result = await this.api.runRepositoryAction(request);
      if (window.goga !== this.api) return;
      if (
        !result ||
        result.projectId !== request.projectId ||
        result.contextId !== request.context?.contextId ||
        result.action !== request.action ||
        !["success", "error"].includes(result.status) ||
        typeof result.log !== "string"
      )
        throw Error(
          msg("workspace.theOperationResponseBelongsToAnotherProjectOrContext"),
        );
      if (result.status === "error")
        this.update({
          ...this.state,
          failures: [
            ...this.state.failures,
            { attemptId, label, target: request.propagation, scope: request.context ?? request.projectId, result: structuredClone(result) },
          ],
        });
    } catch (e) {
      if (window.goga !== this.api) return;
      const error = (e instanceof Error ? e.message : String(e)).replace(
        /^Error invoking remote method 'goga:run-repository-action': (?:Error: )?/,
        "",
      );
      this.update({
        ...this.state,
        failures: [
          ...this.state.failures,
          {
            attemptId, label, target: request.propagation,
            scope: request.context ?? request.projectId,
            result: {
              projectId: request.projectId,
              contextId: request.context?.contextId,
              action: request.action,
              status: "error",
              log: msg("workspace.couldNotCompleteTheOperationRequest"),
              error,
            },
          },
        ],
      });
    } finally {
      const busy = new Map(this.state.busy);
      busy.delete(key);
      const projectRevisions = new Map(this.state.projectRevisions);
      projectRevisions.set(request.projectId, (projectRevisions.get(request.projectId) ?? 0) + 1);
      this.update({ ...this.state, busy, revision: this.state.revision + 1, projectRevisions });
    }
  };
}
const controllers = new WeakMap<DesktopAPI, RepositoryActionController>();
export function useRepositoryActionController() {
  const api = window.goga;
  let controller = controllers.get(api);
  if (!controller) {
    controller = new RepositoryActionController(api);
    controllers.set(api, controller);
  }
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.snapshot,
    controller.snapshot,
  );
  return { ...state, run: controller.run, close: controller.close };
}
