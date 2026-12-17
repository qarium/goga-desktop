import type { GitHunkRequest } from "../shared/git-hunk";
import { t } from "../shared/i18n";
import { commitEntries, type CommitBaseline } from "./git-commit-proof";
import { identity } from "./git-conflict-state";
import { prepareHunkTexts } from "./git-hunk";
import type { NativeGitClient } from "./git-native-client";

const stale = () => Error(t("gitHost.hunkChanged"));
const unsupported = () => Error(t("gitHost.hunkUnsupported"));

export type HunkCommitPlan = Awaited<ReturnType<typeof planHunkCommit>>;

/** The commit tree starts at HEAD, the public index starts at the actual
 * index. Neither is derived from `git add path`, even for a fully staged block. */
export async function planHunkCommit(
  request: GitHunkRequest,
  baseline: CommitBaseline,
  client: NativeGitClient,
) {
  const { path, base, current, head } = request;
  const { admission, recovery, preview, indexTuples } = baseline;
  if (preview.paths.length !== 1 || preview.paths[0] !== path)
    throw Error(t("gitHost.hunkRenameUnsupported"));
  if (head !== admission.head || head !== recovery.head) throw stale();
  const work = recovery.files.find((file) => file.path === path);
  const clean = admission.blobs[path];
  if (
    work?.data == null ||
    !clean ||
    !Buffer.from(work.data, "base64").equals(Buffer.from(current))
  )
    throw stale();

  let original: string | undefined;
  if (head) {
    const tree = await client.run({
      policy: "local-read",
      command: "ls-tree",
      args: ["-z", "--full-tree", head, "--", path],
    });
    if (tree.exitCode !== 0 || !tree.processSettled || tree.signal !== null)
      throw stale();
    original = commitEntries(tree.stdout, true).get(path);
  }
  if (
    original
      ? original.split(" ")[1] !== identity(Buffer.from(base), clean.length)
      : base !== ""
  )
    throw stale();

  const staged = commitEntries(indexTuples).get(path);
  if (original && !staged) throw Error(t("gitHost.hunkIndexConflict"));
  const stagedOid = staged?.split(" ")[1];
  const saved = recovery.indexRecovery?.objects.find(
    (obj) => obj.oid === stagedOid,
  );
  if (staged && !saved) throw stale();

  // Preserve the blob representation proved by Git's clean hash. Avoid
  // transforming any unselected lines through attributes a second time.
  const canonical =
    identity(Buffer.from(current), clean.length) === clean
      ? current
      : current.replace(/\r\n/g, "\n");
  if (identity(Buffer.from(canonical), clean.length) !== clean)
    throw unsupported();
  const { working, index } = prepareHunkTexts(
    { ...request, current: canonical },
    saved ? Buffer.from(saved.data, "base64") : Buffer.alloc(0),
    "commit",
  );
  if (working === base) throw stale();

  const blob = (value: string, mode: string | null) => {
    if (mode !== "100644" && mode !== "100755") throw unsupported();
    const bytes = Buffer.from(value);
    const oid = identity(bytes, clean.length);
    return { bytes, oid, entry: mode + " " + oid };
  };
  // An unstaged/staged executable-bit change is not a change of text.
  const commit = blob(
    working,
    original?.split(" ")[0] ?? admission.modes[path],
  );
  const published = blob(index, staged?.split(" ")[0] ?? admission.modes[path]);
  return { commit, index: published };
}
