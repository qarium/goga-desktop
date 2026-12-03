import { lstat, mkdir, opendir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { listOverviewDirectory, readOverviewFile } from "../project-overview-files";
import { withReadScope } from "../read-scope";
import type { AssistantWorkingDirectory } from "./domain";
import { isAssistantWorkspacePath } from "./workspace-reader";
import { assertLegacyOpenCodeProjectionText } from "./opencode-legacy-projection-admission";

const limits = Object.freeze({ directories: 96, entries: 1_600, depth: 16, bytes: 8 * 1024 * 1024 });
const unavailable = () => Error("OpenCode workspace projection is unavailable");
const inside = (parent: string, child: string) => child === parent || child.startsWith(parent + path.sep);
const canonical = (file: string) => path.isAbsolute(file) && file !== path.sep && path.normalize(file) === file;
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";

type ProjectionInput = Readonly<{
  source: AssistantWorkingDirectory;
  destination: string;
  owner(signal: AbortSignal): Promise<void>;
}>;
type Projection = Readonly<{ files: ReadonlySet<string>; directories: ReadonlySet<string> }>;

/** Snapshot eligible saved text into a launcher-owned empty directory, before
 * the stock OpenCode worker can access it. No current UI file/section is part
 * of this authorization. Never follow an alias, include private data, or give
 * the process a path to the live working copy. */
export function stageOpenCodeWorkspace(input: ProjectionInput, authority: AbortSignal): Promise<Projection> {
  return withReadScope(authority, async () => {
    const { source, destination } = input;
    authority.throwIfAborted();
    if (!canonical(source.path) || !canonical(destination) ||
        inside(source.path, destination) || inside(destination, source.path)) throw unavailable();
    await input.owner(authority);
    authority.throwIfAborted();
    const sourceInfo = await lstat(source.path, { bigint: true });
    const targetInfo = await lstat(destination, { bigint: true });
    if (!sourceInfo.isDirectory() || sourceInfo.dev !== source.dev || sourceInfo.ino !== source.ino ||
        await realpath(source.path) !== source.path ||
        !targetInfo.isDirectory() || Number(targetInfo.uid) !== process.getuid?.() ||
        (targetInfo.mode & 0o077n) !== 0n || await realpath(destination) !== destination) throw unavailable();

    const target = await opendir(destination);
    try { if (await target.read()) throw unavailable(); }
    finally { await target.close(); }

    const files = new Set<string>();
    const directories = new Set(["."]);
    const queue = [{ relative: "", depth: 0 }];
    let entries = 0, bytes = 0;
    for (let index = 0; index < queue.length && index < limits.directories; index++) {
      authority.throwIfAborted();
      const { relative, depth } = queue[index];
      let listing: Awaited<ReturnType<typeof listOverviewDirectory>>;
      try {
        if (relative) {
          const folder = path.join(source.path, relative);
          const stat = await lstat(folder, { bigint: true });
          if (!stat.isDirectory() || stat.dev !== source.dev || await realpath(folder) !== folder) continue;
          // An embedded .git file also marks a distinct worktree/submodule.
          // Do not project that opaque repository, not even its ordinary files.
          const nestedGit = await lstat(path.join(folder, ".git")).catch((error: unknown) => {
            if (!missing(error)) throw error;
            return undefined;
          });
          if (nestedGit) continue;
        }
        listing = await listOverviewDirectory(source.path, relative, source);
      } catch (error) {
        if (!relative || authority.aborted) throw error;
        continue;
      }
      authority.throwIfAborted();
      if (relative) {
        await mkdir(path.join(destination, relative), { mode: 0o700 });
        directories.add(relative);
      }
      for (const entry of listing.entries) {
        authority.throwIfAborted();
        if (entries >= limits.entries || bytes >= limits.bytes) break;
        if (entry.kind === "unsupported" || !isAssistantWorkspacePath(entry.path)) continue;
        entries++;
        if (entry.kind === "directory") {
          if (depth < limits.depth && queue.length < limits.directories)
            queue.push({ relative: entry.path, depth: depth + 1 });
          continue;
        }
        let text: string;
        try {
          const doc = await readOverviewFile(source.path, entry.path, source);
          if (!doc.exists) continue;
          text = doc.text;
          assertLegacyOpenCodeProjectionText(entry.path, text);
        } catch (error) {
          if (authority.aborted) throw error;
          continue;
        }
        const size = Buffer.byteLength(text);
        if (size > limits.bytes - bytes) continue;
        authority.throwIfAborted();
        await writeFile(path.join(destination, entry.path), text, { flag: "wx", mode: 0o600, signal: authority });
        bytes += size;
        files.add(entry.path);
      }
      if (entries >= limits.entries || bytes >= limits.bytes) break;
    }
    await input.owner(authority);
    authority.throwIfAborted();
    const latest = await lstat(destination, { bigint: true });
    if (!latest.isDirectory() || latest.dev !== targetInfo.dev || latest.ino !== targetInfo.ino ||
        await realpath(destination) !== destination) throw unavailable();
    return Object.freeze({ files, directories });
  });
}
