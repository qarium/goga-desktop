import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import guestPin from "../../../resources/assistant/distributions/opencode-guest.json";

export const openCodeGuestPin = Object.freeze({
  ...guestPin,
  archive: Object.freeze(guestPin.archive),
  helpers: Object.freeze(guestPin.helpers),
});

/** Call only from Main, using Electron's app.isPackaged and process.resourcesPath.
 * Never resolve paths from projects, the environment, or the legacy ACP runtime. */
export async function resolvePackagedOpenCodeGuestAssets(
  packaged: boolean,
  resourcesPath: string,
): Promise<string | undefined> {
  if (!packaged || !path.isAbsolute(resourcesPath) ||
      path.basename(resourcesPath) !== "Resources" ||
      path.basename(path.dirname(resourcesPath)) !== "Contents" ||
      !path.basename(path.dirname(path.dirname(resourcesPath))).endsWith(".app"))
    return undefined;
  const folder = path.join(resourcesPath, "assistant-runtimes", "opencode-guest");
  try {
    if (await realpath(folder) !== folder || !(await lstat(folder)).isDirectory())
      return undefined;
    const names = [openCodeGuestPin.archive.name, "LICENSE",
      ...Object.keys(openCodeGuestPin.helpers)].sort();
    const actual = (await readdir(folder)).sort();
    if (names.length !== actual.length ||
        names.some((name, i) => name !== actual[i]))
      return undefined;
    for (const name of names) {
      const file = path.join(folder, name);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.mode & 0o022)
        return undefined;
    }
    return folder;
  } catch {
    return undefined;
  }
}
