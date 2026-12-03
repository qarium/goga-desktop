import { t } from "../shared/i18n";
import {
  AttachedDashboards,
  attachedDashboardOrigin,
  DashboardAttachValidationError,
} from "./attached-dashboards";
import {
  sameDashboardOwner,
  type AttachedDashboard,
  type DashboardOwner,
} from "../shared/attached-dashboard";
import type { ScopeRef } from "../shared/context";
import type { HostService } from "../host/service";
import type { DesktopDiagnosticAttempt } from "../host/desktop-diagnostics";
import type { DiagnosticFailureResult } from "../shared/bridge";
import type { DashboardViews } from "./views";
import {
  allowedDashboardURL,
  dashboardRecoveryAllowed,
} from "../shared/dashboard-connection";

const ownerOf = (scope: ScopeRef): DashboardOwner =>
  typeof scope === "string"
    ? { projectId: scope }
    : { projectId: scope.projectId, context: scope };
export type ConnectedPanel =
  | { kind: "managed"; id: string }
  | { kind: "attached"; panel: AttachedDashboard };
type AttachFlight = {
  key: string;
  owner: DashboardOwner;
  controller: AbortController;
  tentative?: AttachedDashboard;
};

/** External pages are presentation only: never register a child, process lease,
 * notification owner, launch blocker or recovery record in HostService. */
export class WindowDashboards {
  readonly registry = new AttachedDashboards();
  private published = new Map<string, AttachedDashboard>();
  private flight: AttachFlight | null = null;
  // The native view returns a boolean. Retain only the registry's bounded,
  // user-facing pin diagnosis, scoped to this exact local registration.
  private pinErrors = new Map<string, Error>();
  private refreshFlights = new Map<string, Promise<void | DiagnosticFailureResult>>();
  private disposed = false;
  constructor(
    private host: HostService,
    private views: DashboardViews,
    private changed: (rows: AttachedDashboard[]) => void,
  ) {}
  list() {
    return [...this.published.values()];
  }
  private publish() {
    if (!this.disposed) this.changed(this.list());
  }
  reconcile(runs:readonly {id:string}[] = this.host.runCatalog()) {
    this.views.reconcile([
      ...runs.map((r) => r.id),
      ...this.registry.all().map((r) => r.id),
    ]);
  }
  async opened(id: string, url: string) {
    const row = this.registry.all().find((r) => r.id === id);
    if (!row || row.url !== new URL(url).origin) return false;
    await this.verify(row);
    return !this.disposed && !!this.registry.get(row.owner, id);
  }
  private async verify(row: AttachedDashboard) {
    try {
      return await this.registry.revalidate(
        row.owner,
        row.id,
        this.flight?.tentative?.id === row.id
          ? this.flight.controller.signal
          : undefined,
      );
    } catch (error) {
      if (error instanceof Error && this.registry.get(row.owner, row.id))
        this.pinErrors.set(row.id, error);
      throw error;
    }
  }
  private releaseTentative(flight: AttachFlight) {
    const row = flight.tentative;
    if (!row) return;
    flight.tentative = undefined;
    this.views.remove(row.id);
    this.registry.detach(row.owner, row.id);
    this.pinErrors.delete(row.id);
  }
  async connect(
    scope: ScopeRef,
    url: string,
    key: string,
  ): Promise<ConnectedPanel | DiagnosticFailureResult> {
    if (this.flight || this.disposed)
      throw Error(t("native.attachPending"));
    const origin = attachedDashboardOrigin(url);
    const owner = ownerOf(scope);
    const controller = new AbortController(),
      flight: AttachFlight = { key, owner, controller };
    this.flight = flight;
    let result: ConnectedPanel | undefined;
    let diagnostic: DesktopDiagnosticAttempt | undefined;
    // Resolving a status or reusing an already observed page is not a native load.
    let nativeLoadStarted = false;
    const invocation = { kind: "operation", operation: "run.dashboard.attach" } as const;
    const check = () => {
      if (controller.signal.aborted || this.disposed)
        throw Error(t("native.attachCancelled"));
    };
    try {
      await this.host.withDemonstrationOwner(scope, async () => {
        check();
        diagnostic = await this.host.beginDashboardDiagnostic(scope, "run.dashboard.attach");
        check();
        const row = await this.registry.attach(owner, origin, controller.signal);
        const existing = this.published.has(row.id);
        if (!existing) flight.tentative = row;
        this.pinErrors.delete(row.id);
        check();
        // An existing observation can never become a process-control capability.
        if (existing) {
          this.published.set(row.id, row);
          this.publish();
          result = { kind: "attached", panel: row };
          return;
        }
        const managed = this.host
          .runCatalog()
          .find(
            (r) =>
              r.kind !== "build" &&
              r.status === "running" &&
              dashboardRecoveryAllowed(r) &&
              !!r.url &&
              allowedDashboardURL(r.url) &&
              new URL(r.url).origin === row.url &&
              r.dashboardReconnect &&
              r.dashboardRunId === row.runId,
          );
        if (managed) {
          if (
            !sameDashboardOwner(owner, {
              projectId: managed.projectId,
              context: managed.context,
            })
          )
            throw new DashboardAttachValidationError(
              t("native.managedElsewhere"),
            );
          this.registry.detach(owner, row.id);
          flight.tentative = undefined;
          result = { kind: "managed", id: managed.id };
          return;
        }
        this.reconcile();
        nativeLoadStarted = true;
        if (!(await this.views.restore(row.id, row.url)))
          throw (
            this.pinErrors.get(row.id) ??
            Error(
              t("native.openVerifiedDashboard"),
            )
          );
        check();
        const loaded = this.registry.get(owner, row.id);
        if (!loaded) throw Error(t("native.dashboardDetached"));
        this.published.set(row.id, loaded);
        flight.tentative = undefined;
        this.publish();
        result = { kind: "attached", panel: loaded };
      });
      if (!result) throw Error(t("native.attachUnconfirmed"));
      this.host.finishDashboardDiagnostic(diagnostic, "succeeded", nativeLoadStarted ? invocation : undefined);
      return result;
    } catch (e) {
      this.releaseTentative(flight);
      const rejected = controller.signal.aborted || this.disposed || e instanceof DashboardAttachValidationError;
      const ref = this.host.finishDashboardDiagnostic(diagnostic, rejected ? "unconfirmed" : "failed",
        !rejected && nativeLoadStarted ? invocation : undefined);
      check();
      if (ref) return { diagnosticFailure: {
        message: e instanceof Error ? e.message : t("native.openVerifiedDashboard"),
        ref: ref.errorRef,
      } };
      throw e;
    } finally {
      if (this.flight?.controller === controller) this.flight = null;
    }
  }
  cancel(key: string) {
    const flight = this.flight;
    if (!flight || flight.key !== key) return;
    this.flight = null;
    flight.controller.abort();
    this.releaseTentative(flight);
  }
  require(scope: ScopeRef, id: string) {
    const row = this.registry.get(ownerOf(scope), id);
    if (!row || !this.published.has(id))
      throw Error(t("native.dashboardOutsideWorkspace"));
    return row;
  }
  select(scope: ScopeRef, id: string) {
    this.require(scope, id);
    this.views.select(id);
  }
  detach(scope: ScopeRef, id: string) {
    const row = this.require(scope, id);
    this.views.remove(id);
    this.registry.detach(row.owner, id);
    this.published.delete(id);
    this.pinErrors.delete(id);
    this.publish();
  }
  forgetProject(id: string) {
    if (this.flight?.owner.projectId === id) this.cancel(this.flight.key);
    for (const row of this.list())
      if (row.owner.projectId === id)
        this.detach(row.owner.context ?? id, row.id);
  }
  async dashboardFailed(id: string) {
    const row = this.published.get(id);
    // Attach and refresh report their own errors. A tentative view has no published owner.
    if (!row || this.disposed || this.refreshFlights.has(id)) return;
    const attempt = await this.host.beginDashboardDiagnostic(
      row.owner.context ?? row.owner.projectId, "run.dashboard.load", "background",
    );
    const stillAttached = !this.disposed && this.published.get(id) === row;
    return this.host.finishDashboardDiagnostic(attempt, stillAttached ? "failed" : "unconfirmed",
      stillAttached ? { kind: "operation", operation: "run.dashboard.load" } : undefined);
  }
  async refresh(scope: ScopeRef, id: string, recover: boolean) {
    const row = this.require(scope, id);
    if (!this.views.isTarget(id)) throw Error(t("native.dashboardUnselected"));
    const previous = this.refreshFlights.get(id);
    if (previous) return previous;
    const flight = this.refreshPanel(row, recover).finally(() => this.refreshFlights.delete(id));
    this.refreshFlights.set(id, flight);
    return flight;
  }
  private async refreshPanel(row: AttachedDashboard, recover: boolean): Promise<void | DiagnosticFailureResult> {
    const { id, owner } = row;
    const diagnostic = await this.host.beginDashboardDiagnostic(owner.context ?? owner.projectId, "run.dashboard.refresh");
    try {
      await this.refreshView(row, recover);
      this.host.finishDashboardDiagnostic(diagnostic, "succeeded",
        { kind: "operation", operation: "run.dashboard.refresh" });
    } catch (error) {
      // A false reload result may come from a stale selection or pin check
      // before Chromium received any navigation. Do not attest to an invocation.
      const live = !this.disposed && this.published.has(id) && this.views.isTarget(id);
      const ref = this.host.finishDashboardDiagnostic(diagnostic, live ? "failed" : "unconfirmed");
      if (ref) return { diagnosticFailure: {
        message: error instanceof Error ? error.message : t("native.refreshAttachedFailed"),
        ref: ref.errorRef,
      } };
      throw error;
    }
  }
  private async refreshView(row: AttachedDashboard, recover: boolean) {
    const { id } = row;
    if (!this.published.has(id) || !this.views.isTarget(id)) throw Error(t("native.dashboardUnselected"));
    this.pinErrors.delete(id);
    const check = async () => {
      await this.verify(row);
      return this.published.has(id);
    };
    const ok =
      recover && this.views.needsRestore(id)
        ? (await check()) &&
          this.views.isTarget(id) &&
          (await this.views.restore(id, row.url))
        : await this.views.refresh(id, check);
    if (!ok)
      throw (
        this.pinErrors.get(id) ??
        Error(
          t("native.refreshAttachedFailed"),
        )
      );
    if (this.published.has(id)) {
      const next = this.registry.get(row.owner, id);
      if (next) {
        this.published.set(id, next);
        this.publish();
      }
    }
  }
  dispose() {
    this.disposed = true;
    if (this.flight) this.cancel(this.flight.key);
    this.registry.dispose();
    this.published.clear();
    this.pinErrors.clear();
  }
}
