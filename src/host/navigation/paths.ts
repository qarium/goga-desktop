import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isOverviewPath } from "../../shared/project-overview";
import {
  navPointSchema,
  type NavLocation,
} from "../../shared/overview-navigation";

/** root is already physical. Do not translate a symlink into another editor path. */
export async function documentUri(
  root: string,
  relative: string,
): Promise<string> {
  if (!isOverviewPath(relative)) throw Error("file-refused");
  const absolute = path.join(root, relative);
  if ((await realpath(absolute)) !== absolute) throw Error("file-refused");
  const info = await lstat(absolute);
  if (!info.isFile() || info.nlink !== 1) throw Error("file-refused");
  return pathToFileURL(absolute).href;
}

export async function definitionTargets(
  root: string,
  response: unknown,
  signal: AbortSignal,
): Promise<{ targets: NavLocation[]; outsideWorkspace: boolean }> {
  const targets: NavLocation[] = [],
    seen = new Set<string>();
  let outsideWorkspace = false;
  const list = Array.isArray(response) ? response : [response];
  for (const item of list) {
    signal.throwIfAborted();
    if (!item || typeof item !== "object") continue;
    const link = "targetUri" in item;
    const uri = link ? item.targetUri : item.uri;
    const range = link ? item.targetSelectionRange : item.range;
    const start = navPointSchema.safeParse(range?.start),
      end = navPointSchema.safeParse(range?.end);
    if (typeof uri !== "string" || !start.success || !end.success) continue;
    if (
      end.data.line < start.data.line ||
      (end.data.line === start.data.line &&
        end.data.character < start.data.character)
    )
      continue;
    let file: string;
    try {
      const url = new URL(uri);
      if (url.protocol !== "file:" || url.host || url.search || url.hash)
        continue;
      file = path.relative(root, fileURLToPath(url));
      // Report the boundary, never the external path. Do not stat or resolve it.
      if (file === ".." || file.startsWith(".." + path.sep) || path.isAbsolute(file)) {
        outsideWorkspace = true;
        continue;
      }
      if (!isOverviewPath(file)) continue;
      await documentUri(root, file);
    } catch {
      continue;
    }
    const target = { path: file, start: start.data, end: end.data };
    const key = JSON.stringify(target);
    if (!seen.has(key)) {
      seen.add(key);
      targets.push(target);
    }
  }
  return { targets, outsideWorkspace };
}
