import type { DesktopAPI } from "../../shared/bridge";
import type { ScopeRef } from "../../shared/context";
import { t } from "../../shared/i18n";
import { applyIndexHunk, applyLineHunk, lineHunks, type LineHunk } from "../../shared/line-changes";
import { gitSummaryCacheFor } from "../git-summary-cache";
import { readWithSignalUsing } from "../read-request";
import type { OverviewStore } from "./store";

const stale = () => Error(t("gitHost.hunkChanged"));
const overlap = () => Error(t("gitHost.hunkDirtyOverlap"));

// The editor may contain other, deliberately unsaved work. Locate the selected
// interval by HEAD coordinates, never by its current (shifted) line number.
function diskBlock(base: string, disk: string, draft: string, hunk: LineHunk, commit: boolean) {
  const selected = applyLineHunk(base, draft, hunk, "commit");
  const find = (text: string) =>
    lineHunks(base, text).findIndex(
      (candidate) =>
        candidate.a === hunk.a &&
        candidate.old.length === hunk.old.length &&
        applyLineHunk(base, text, candidate, "commit") === selected,
    );
  const index = find(disk);
  if (index >= 0) return { text: disk, index };
  const projected = applyIndexHunk(base, disk, draft, hunk, "commit");
  if (projected === null) throw overlap();
  if (!commit) return null; // Entirely local edit: neither disk nor index should change.
  const mapped = find(projected);
  if (mapped < 0) throw overlap();
  return { text: projected, index: mapped };
}

export async function applyEditorHunk(
  api: DesktopAPI,
  store: OverviewStore,
  scope: ScopeRef,
  path: string,
  head: string | null | undefined,
  base: string,
  draft: string,
  index: number,
  message?: string,
) {
  const commit = message !== undefined;
  const selected = lineHunks(base, draft)[index];
  if (!selected) throw stale();
  const signal = new AbortController().signal;
  const cache = gitSummaryCacheFor(api);
  await store.withChangeBlock(
    path,
    scope,
    draft,
    async ({ document, check, accept, invalidate }) => {
      const disk = document.text;
      const target =
        disk === draft ? { text: disk, index } : diskBlock(base, disk, draft, selected, commit);
      const nextDraft = commit ? draft : applyLineHunk(base, draft, selected, "rollback");
      if (!target) {
        accept(document, nextDraft);
        return;
      }
      const invalidateGit = () => {
        invalidate();
        cache.invalidate(scope);
      };
      const saving = target.text !== disk;
      if (head === undefined || saving) {
        const summary = await readWithSignalUsing(api, signal, "readGitSummary", scope);
        check();
        if (
          summary.head === undefined ||
          summary.repository === "missing" ||
          (head !== undefined && summary.head !== head)
        )
          throw stale();
        head = summary.head;
      }
      if (saving) {
        const updated = await api.saveOverviewFile(scope, path, target.text, document.version);
        invalidateGit();
        if (updated.text !== target.text) throw stale();
        accept(updated, draft);
      }
      const request = {
        scope,
        path,
        head,
        base,
        current: target.text,
        index: target.index,
        message: message ?? "",
      };
      const { token } = await readWithSignalUsing(
        api,
        signal,
        commit ? "prepareGitHunk" : "prepareGitHunkRollback",
        request,
      );
      check();
      try {
        const result = commit
          ? await api.executeGitCommit(token)
          : await api.executeGitDiscard(token);
        if (result.status !== (commit ? "committed" : "discarded"))
          throw Error(result.message || t("gitHost.hunkReview"));
        if (!commit) {
          // A post-write reload must not silently adopt an outside edit as the
          // baseline of this draft. Verify exactly the operation we confirmed.
          const updated = await api.readOverviewFile(scope, path);
          const expected = applyLineHunk(
            base,
            disk,
            lineHunks(base, disk)[target.index],
            "rollback",
          );
          if (updated.text !== expected) throw stale();
          accept(updated, nextDraft);
        }
      } finally {
        invalidateGit();
      }
    },
  );
}
