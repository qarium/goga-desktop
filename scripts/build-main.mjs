import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { buildTerminalNative } from "./terminal-native-build.mjs";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

execFileSync(process.execPath, [fileURLToPath(new URL("./assistant-skill-source.mjs",import.meta.url)), "--check"], { stdio: "inherit" });

// Compile-time input to the signed Apple Silicon application. Release packaging
// stages and pins the SDK first; the running app cannot enable or override it.
let nativeOpenCodeSeal;
const directOpenCodeCandidate = process.env.GOGA_BUILD_DIRECT_OPENCODE === "1";
if (directOpenCodeCandidate && process.env.GOGA_BUILD_NATIVE_OPENCODE !== "1")
  throw Error("The direct OpenCode candidate requires the sealed native SDK");
if (process.env.GOGA_BUILD_NATIVE_OPENCODE === "1") {
  if (process.platform !== "darwin" || process.arch !== "arm64")
    throw Error("The native OpenCode candidate requires Apple Silicon");
  const contents = await readFile("dist-electron/assistant-runtimes/opencode-sdk-arm64/integrity.json");
  nativeOpenCodeSeal = createHash("sha256").update(contents).digest("hex");
}
await mkdir("dist-electron/assets", { recursive: true });
await copyFile("resources/icon.png", "dist-electron/assets/icon.png");
await build({
  entryPoints: [
    { in: "src/main/dispatch.cjs", out: "index" },
    "src/main/preload.ts",
    "src/main/afm-preload.ts",
    "src/main/terminal-preload.ts",
    "src/main/terminal-bootstrap.ts",
    "src/main/acceptance-host.ts",
    "src/main/claude-contract-host.ts",
    "src/main/opencode-contract-host.ts",
    { in: "src/native/claude-stock-shell.ts", out: "claude-stock-shell" },
    { in: "src/native/claude-stock-demo.ts", out: "claude-stock-demo" },
  ],
  outdir: "dist-electron",
  bundle: true,
  platform: "node",
  format: "cjs",
  outExtension: { ".js": ".cjs" },
  external: ["electron", "node-pty"],
  target: "node22",
  sourcemap: true,
  plugins: !nativeOpenCodeSeal ? [] : [{
    name: "sealed-native-opencode-candidate",
    setup(pipeline) {
      const sealModule = resolve("src/main/opencode-native-build-seal.ts");
      pipeline.onLoad({filter:/opencode-native-build-seal\.ts$/}, ({path}) => {
        if (path !== sealModule) return;
        return {contents:
          "export const desktopNativeOpenCodeManifestSHA = " + JSON.stringify(nativeOpenCodeSeal) + ";\n" +
          "export const desktopNativeOpenCodeDirect = " + JSON.stringify(directOpenCodeCandidate) + ";",loader:"ts"};
      });
    },
  }],
});

await build({
  entryPoints: ["src/terminal/entry.ts"],
  bundle: true,
  platform: "browser",
  format: "esm",
  outfile: "dist/terminal/terminal.js",
  target: "chrome120",
});
await mkdir("dist/terminal", { recursive: true });
const html = await readFile("src/terminal/terminal.html", "utf8");
await writeFile(
  "dist/terminal/index.html",
  html.replace('src="./entry.ts"', 'src="./terminal.js"'),
);
await buildTerminalNative();
