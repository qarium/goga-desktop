import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { constants } from "node:fs";
import { fileURLToPath } from "node:url";
import { documentUri } from "./paths";
import type { NavLanguage } from "../../shared/overview-navigation";
import { swiftToolchain } from "./swift-toolchain";
import { NavigationSetupError } from "./bindings";

export function navigationEnvironment(
  projectEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  // Language services need build paths, not the credentials of Desktop or its parent.
  // In particular, do not inherit Electron/Node module injection from the launcher.
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "CFFIXED_USER_HOME",
    "CLANG_MODULE_CACHE_PATH",
    "TMPDIR",
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "XDG_CACHE_HOME",
    "XDG_CONFIG_HOME",
    "DEVELOPER_DIR",
    "SDKROOT",
    "TOOLCHAINS",
    "SOURCEKIT_TOOLCHAIN_PATH",
    "GOROOT",
    "GOPATH",
    "GOCACHE",
    "GOMODCACHE",
    "GOOS",
    "GOARCH",
    "CGO_ENABLED",
    "JAVA_HOME",
    "GRADLE_USER_HOME",
    "GRADLE_HOME",
    "GRADLE_RO_DEP_CACHE",
    "VIRTUAL_ENV",
    "PYTHONPATH",
    "SWIFTPM_MODULECACHE_OVERRIDE",
  ]) {
    const value = projectEnv[key] ?? process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export async function bundledNavigationLaunch(
  resources: string,
  root: string,
  language: NavLanguage,
  projectEnv: NodeJS.ProcessEnv,
) {
  const file = (...parts: string[]) => path.join(resources, ...parts);
  const env = navigationEnvironment(projectEnv);
  const executable = async (file: string) => {
    try {
      await access(file, constants.X_OK);
      return (await stat(file)).isFile();
    } catch {
      return false;
    }
  };
  const onPath = async (name: string) => {
    for (const directory of (env.PATH ?? "").split(path.delimiter))
      if (
        path.isAbsolute(directory) &&
        (await executable(path.join(directory, name)))
      )
        return true;
    return false;
  };
  let command: string;
  let args: string[] = [];
  let initializationOptions: Record<string, unknown> | undefined;
  let settings: Record<string, unknown> | undefined;
  const required = async (p: string, mode: number) => {
    try {
      await access(p, mode);
    } catch {
      throw new NavigationSetupError("server-unavailable");
    }
  };
  if (language === "javascript" || language === "python") {
    const entry =
      language === "python"
        ? file("python", "pyright", "langserver.index.js")
        : file("javascript", "typescript-language-server", "lib", "cli.mjs");
    await required(entry, constants.R_OK);
    command = process.execPath;
    args = [entry, "--stdio"];
    env.ELECTRON_RUN_AS_NODE = "1";
    if (language === "javascript") {
      const ts = file("javascript", "typescript", "lib", "tsserver.js");
      await required(ts, constants.R_OK);
      initializationOptions = {
        tsserver: { path: ts, useSyntaxServer: "never" },
        disableAutomaticTypingAcquisition: true,
      };
    }
    if (language === "python") {
      const venvPython = path.join(root, ".venv", "bin", "python");
      if (
        await access(venvPython, constants.X_OK).then(
          () => true,
          () => false,
        )
      )
        settings = { python: { pythonPath: venvPython } };
    }
  } else {
    // Kotlin is prepared by source set, never by starting a whole-repository server.
    if (language === "kotlin")
      throw new NavigationSetupError("server-unavailable");
    command =
      language === "swift"
        ? file("swift", "bin", "sourcekit-lsp")
        : file("golang", "gopls");
    await required(command, constants.X_OK);
    if (language === "swift") {
      try {
        Object.assign(env, await swiftToolchain(env, root));
      } catch {
        throw new NavigationSetupError("toolchain-unavailable");
      }
    }
    if (language === "golang") {
      if (env.GOROOT) {
        // gopls launches "go" by name, even when GOROOT is set. Keep the
        // executable and standard library from the same selected SDK.
        const bin = path.join(env.GOROOT, "bin");
        if (
          !path.isAbsolute(env.GOROOT) ||
          !(await executable(path.join(bin, "go")))
        )
          throw new NavigationSetupError("toolchain-unavailable");
        env.PATH = [
          bin,
          ...(env.PATH ?? "")
            .split(path.delimiter)
            .filter((p) => p && p !== bin),
        ].join(path.delimiter);
      } else if (!(await onPath("go")))
        throw new NavigationSetupError("toolchain-unavailable");
      // Honor the project's workspace selection, not one inherited from the
      // app launcher (which may name an entirely different checkout).
      const work = projectEnv.GOWORK;
      if (work === "auto" || work === "off") env.GOWORK = work;
      else if (work) {
        try {
          if (!path.isAbsolute(work)) throw Error("relative-workspace");
          const physical = await realpath(root);
          const relative = path.relative(root, work);
          const uri = await documentUri(physical, relative);
          env.GOWORK = fileURLToPath(uri);
        } catch {
          throw new NavigationSetupError("go-workspace-unavailable");
        }
      }
      Object.assign(env, {
        GOTOOLCHAIN: "local",
        GOPROXY: "off",
        GOSUMDB: "off",
        GOTELEMETRY: "off",
      });
    }
  }
  return {
    language,
    root,
    command,
    args,
    env,
    initializationOptions,
    settings,
  };
}
