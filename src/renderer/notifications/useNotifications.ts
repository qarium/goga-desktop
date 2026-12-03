import { useEffect, useRef, useState } from "react";
import {
  NotificationSnapshotSchema,
  type NotificationSnapshot,
} from "../../shared/notifications";
import type { DesktopDiagnosticOperation } from "../../shared/desktop-diagnostics";
import { preparationErrorMessage } from "../preparation-error";

const empty: NotificationSnapshot = {
  revision: 0,
  records: [],
  throughSequence: 0,
  hasMore: false,
  unreadCount: 0,
  byProject: {},
  byRun: {},
  unreadRunIds: [],
  systemEnabled: false,
};
type NotificationOperation = Extract<DesktopDiagnosticOperation, `app.notifications.${string}` | "app.notification.open">;
type NotificationFailure = { message: string; operation: NotificationOperation; occurrenceId: string };

export function useNotifications() {
  const [snapshot, setSnapshot] = useState(empty);
  const [open, setOpen] = useState(false),
    [failure, setFailure] = useState<NotificationFailure>(),
    [busy, setBusy] = useState(false);
  const [available, setAvailable] = useState(false);
  const revision = useRef(-1),
    cursor = useRef<number | undefined>(undefined),
    generation = useRef(0),
    operationInFlight = useRef(false),
    alive = useRef(true);
  const canClear = typeof window.goga.clearNotifications === "function";
  const report = (e: unknown, operation: NotificationOperation) => {
    if (alive.current) setFailure({
      message: preparationErrorMessage(e), operation, occurrenceId: crypto.randomUUID(),
    });
  };
  const apply = (value: unknown) => {
    const next = NotificationSnapshotSchema.parse(value);
    if (!alive.current || next.revision < revision.current) return;
    revision.current = next.revision;
    setSnapshot(next);
    setFailure(previous => {
      if (!next.error) return undefined;
      if (previous?.operation === "app.notifications.read" && previous.message === next.error) return previous;
      return { message: next.error, operation: "app.notifications.read", occurrenceId: crypto.randomUUID() };
    });
  };
  const load = async (beforeSequence?: number) => {
    const request = ++generation.current;
    cursor.current = beforeSequence;
    try {
      const next = await window.goga.notifications({ beforeSequence });
      if (request === generation.current) apply(next);
    } catch (e) {
      if (request === generation.current) report(e, "app.notifications.read");
    }
  };
  useEffect(() => {
    alive.current = true;
    if (
      typeof window.goga.notifications !== "function" ||
      typeof window.goga.onNotifications !== "function"
    )
      return;
    setAvailable(true);
    const off = window.goga.onNotifications((next) => {
      if (cursor.current === undefined) apply(next);
      else {
        // Keep the older page in place, but update every counter immediately.
        if (next.revision >= revision.current) {
          revision.current = next.revision;
          setSnapshot((old) => ({
            ...next,
            records: old.records,
            hasMore: old.hasMore,
          }));
        }
        void load(cursor.current);
      }
    });
    void load();
    return () => {
      alive.current = false;
      generation.current++;
      off();
    };
  }, []);
  const execute = async (
    action: () => Promise<NotificationSnapshot>,
    operation: NotificationOperation,
    returnToLatest = false,
  ) => {
    if (operationInFlight.current) return;
    operationInFlight.current = true;
    setBusy(true);
    try {
      const value = await action();
      if (!alive.current) return;
      if (returnToLatest) {
        const wasOlder = cursor.current !== undefined;
        cursor.current = undefined;
        // Never let an older page in flight restore the dismissed records.
        generation.current++;
        // Older pages retain their records when a push updates the counters.
        // If the push was newer than this reply, fetch the latest full page.
        if (wasOlder && value.revision < revision.current) await load();
        else apply(value);
      } else if (cursor.current === undefined) apply(value);
      else await load(cursor.current);
    } catch (e) {
      report(e, operation);
    } finally {
      operationInFlight.current = false;
      if (alive.current) setBusy(false);
    }
  };
  return {
    snapshot,
    open,
    setOpen,
    error: failure?.message ?? "",
    errorOperation: failure?.operation,
    errorOccurrenceId: failure?.occurrenceId,
    report,
    busy,
    available,
    canClear,
    read: (id: string, sequence?: number) =>
      execute(() => window.goga.markNotificationRead(id, sequence), "app.notifications.mark-read"),
    readAll: () =>
      execute(() => window.goga.markAllNotificationsRead(snapshot.throughSequence), "app.notifications.mark-read"),
    clear: () => {
      if (!canClear || !snapshot.throughSequence) return;
      return execute(
        () => window.goga.clearNotifications(snapshot.throughSequence),
        "app.notifications.clear",
        true,
      );
    },
    setSystem: (enabled: boolean) =>
      execute(() => window.goga.setSystemNotifications(enabled), "app.notifications.settings"),
    earlier: () => load(snapshot.records.at(-1)?.sequence),
    latest: () => load(),
    older: cursor.current !== undefined,
  };
}
export type NotificationsController = ReturnType<typeof useNotifications>;
