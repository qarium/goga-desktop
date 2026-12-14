import { t as tr } from "../shared/i18n";
import path from "node:path";
import { lstat, mkdir, opendir } from "node:fs/promises";
import {
  overviewContractDirectoriesSchema,
  type OverviewContractBatch,
  isOverviewPath,
  type OverviewDirectory,
  type OverviewEntry,
} from "../shared/project-overview";
import {
  readSourceFile,
  saveSourceFile,
  sourceDirectories,
  verifySourceDirectories,
  type SourceRootIdentity,
} from "./project-documents";
import { assertReadActive } from "./read-scope";
const MAX_ENTRIES = 2048,
  MAX_SEARCH = 10000,
  MAX_DEPTH = 32;
const validate = (p: string, root = false) => {
  if (!isOverviewPath(p, root)) throw Error(tr("host.invalidFilePath"));
};
export async function listOverviewDirectory(
  root: string,
  relative: string,
  expectedRoot?: SourceRootIdentity,
): Promise<OverviewDirectory> {
  validate(relative, true);
  assertReadActive();
  const dirs = await sourceDirectories(root, relative, false, expectedRoot);
  const entries: OverviewEntry[] = [];
  let truncated = false;
  const directory = await opendir(path.join(root, relative));
  for await (const e of directory) {
    assertReadActive();
    if (e.name.toLowerCase() === ".git") continue;
    if (entries.length >= MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const p = relative ? relative + "/" + e.name : e.name;
    if (!isOverviewPath(p)) continue;
    entries.push({
      path: p,
      name: e.name,
      kind: e.isSymbolicLink()
        ? "unsupported"
        : e.isDirectory()
          ? "directory"
          : e.isFile()
            ? "file"
            : "unsupported",
      ...(e.isSymbolicLink()
        ? { reason: tr("host.cannotOpenASymbolicLink") }
        : {}),
    });
  }
  await verifySourceDirectories(dirs.identities);
  entries.sort(
    (a, b) =>
      Number(b.kind === "directory") - Number(a.kind === "directory") ||
      a.name.localeCompare(b.name),
  );
  return { path: relative, entries, truncated };
}
/** Tree navigation tolerates external moves below (never including) the registered root.
 * Other consumers of the strict listing, including recursive searches, retain their errors. */
export async function listOverviewTreeDirectory(root: string, relative: string): Promise<OverviewDirectory> {
  try {
    return await listOverviewDirectory(root, relative);
  } catch (error) {
    if (!relative || (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    assertReadActive();
    const checked = await sourceDirectories(root, relative, true);
    if (!checked.missing) throw error;
    await verifySourceDirectories(checked.identities);
    return {path: relative, entries: [], truncated: false, missing: true};
  }
}
/**
 * Discover contract rows without reading source text or applying the ordinary
 * tree's per-directory display cap. Every returned folder is a continuation;
 * one active renderer read at a time keeps broad projects cancelable.
 */
export async function scanOverviewContracts(root: string, paths: string[]): Promise<OverviewContractBatch> {
  overviewContractDirectoriesSchema.parse(paths);
  const result: OverviewContractBatch = { entries: [], directories: [], partial: false };
  for (const relative of paths) {
    assertReadActive();
    const inUsages = relative.split("/").includes(".usages");
    try {
      const { identities } = await sourceDirectories(root, relative, false);
      const entries: OverviewEntry[] = [];
      const children: string[] = [];
      for await (const item of await opendir(path.join(root, relative))) {
        assertReadActive();
        const name = item.name;
        if (!item.isDirectory() && !inUsages && name !== ".usages" && name !== "CODEMANIFEST") continue;
        const p = relative ? relative + "/" + name : name;
        if (!isOverviewPath(p) || item.isSymbolicLink()) continue;
        if (item.isDirectory()) {
          children.push(p);
          if (inUsages || name === ".usages") entries.push({ path: p, name, kind: "directory" });
        } else if (item.isFile() && (inUsages || name === ".usages" || name === "CODEMANIFEST")) {
          entries.push({ path: p, name, kind: "file" });
        }
      }
      await verifySourceDirectories(identities);
      for (const e of entries) result.entries.push(e);
      for (const p of children) result.directories.push(p);
    } catch (error) {
      // An unreadable or concurrently removed child must not mask its siblings.
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (!relative || !["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(code)) throw error;
      result.partial = true;
    }
  }
  return result;
}
export async function searchOverviewFiles(
  root: string,
  relative: string,
  query: string,
): Promise<OverviewDirectory> {
  validate(relative, true);
  if (!query.trim() || query.length > 256)
    throw Error(tr("host.enterAFileNameUpTo256Characters"));
  const result: OverviewDirectory = {
    path: relative,
    entries: [],
    truncated: false,
  };
  let visited = 0;
  const visit = async (p: string, depth: number): Promise<void> => {
    assertReadActive();
    if (depth > MAX_DEPTH || visited >= MAX_SEARCH) {
      result.truncated = true;
      return;
    }
    const listing = await listOverviewDirectory(root, p);
    result.truncated ||= listing.truncated;
    for (const e of listing.entries) {
      if (++visited > MAX_SEARCH) {
        result.truncated = true;
        return;
      }
      if (
        e.kind !== "unsupported" &&
        e.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())
      ) {
        result.entries.push(e);
        if (result.entries.length >= MAX_ENTRIES) {
          result.truncated = true;
          return;
        }
      }
      if (e.kind === "directory") await visit(e.path, depth + 1);
      if (visited >= MAX_SEARCH || result.entries.length >= MAX_ENTRIES) {
        result.truncated = true;
        return;
      }
    }
  };
  await visit(relative, 0);
  return result;
}
export { readOverviewPreview, readOverviewPage, searchOverviewFile } from "./project-documents";
export const readOverviewFile = readSourceFile;
export const saveOverviewFile = saveSourceFile;
export async function createOverviewEntry(
  root: string,
  relative: string,
  kind: "file" | "directory",
  text = "",
  guard?: () => Promise<void>,
) {
  validate(relative);
  if (kind === "file")
    return saveSourceFile(root, relative, text, "missing", guard);
  if (kind !== "directory") throw Error(tr("host.invalidFileType"));
  const parent = await sourceDirectories(
    root,
    path.dirname(relative) === "." ? "" : path.dirname(relative),
  );
  await guard?.();
  await verifySourceDirectories(parent.identities);
  await mkdir(path.join(root, relative), { recursive: false });
  await verifySourceDirectories(parent.identities);
  const created = await lstat(path.join(root, relative));
  if (!created.isDirectory() || created.isSymbolicLink())
    throw Error(tr("host.folderChangedDuringCreation"));
  return null;
}
