import { execFileSync } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
export async function qualificationApp(app, run = execFileSync) {
  if (!path.isAbsolute(app) || !app.endsWith(".app"))
    throw Error("Use an absolute NAVIGATION_APP bundle path");
  const physical = await realpath(app),
    contents = path.join(physical, "Contents");
  // The local build is ad-hoc signed. Check the full resource seal; a bundle
  // suffix or a manifest string alone is not evidence of a packaged runtime.
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", physical], {
    timeout: 180000,
  });
  const plist = (key) =>
    run(
      "/usr/libexec/PlistBuddy",
      ["-c", "Print " + key, path.join(contents, "Info.plist")],
      { encoding: "utf8" },
    ).trim();
  if (
    plist("CFBundleIdentifier") !== "local.goga.desktop" ||
    plist("CFBundleExecutable") !== "Goga Desktop"
  )
    throw Error("Not a signed Goga Desktop bundle");
  const nodeRuntime = path.join(contents, "MacOS", "Goga Desktop"),
    assets = path.join(contents, "Resources", "navigation-runtimes");
  if (
    (await realpath(nodeRuntime)) !== nodeRuntime ||
    !(await stat(nodeRuntime)).isFile()
  )
    throw Error("Invalid Goga Desktop executable");
  if (
    (await realpath(assets)) !== assets ||
    !(await stat(assets)).isDirectory()
  )
    throw Error("Missing packaged navigation resources");
  return { nodeRuntime, assets };
}
