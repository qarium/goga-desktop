import type { GitHunkRequest } from "../shared/git-hunk";
import { t } from "../shared/i18n";
import {
  applyIndexHunk,
  applyLineHunk,
  lineHunks,
} from "../shared/line-changes";

/** Callers bind the three documents to the admitted Git snapshot. Recompute
 * the selected range in the host; the renderer never supplies a patch. */
export function prepareHunkTexts(
  request: GitHunkRequest,
  staged: Buffer,
  direction: "commit" | "rollback",
) {
  const { base, current } = request;
  if (
    staged.length > 1024 * 1024 ||
    staged.includes(0) ||
    base.includes("\0") ||
    current.includes("\0")
  )
    throw Error(t("gitHost.hunkUnsupported"));
  const indexText = staged.toString("utf8");
  if (!Buffer.from(indexText).equals(staged))
    throw Error(t("gitHost.hunkUnsupported"));
  const hunk = lineHunks(base, current)[request.index];
  if (!hunk) throw Error(t("gitHost.hunkChanged"));
  const index = applyIndexHunk(base, indexText, current, hunk, direction);
  if (index === null) throw Error(t("gitHost.hunkIndexConflict"));
  return { working: applyLineHunk(base, current, hunk, direction), index };
}
