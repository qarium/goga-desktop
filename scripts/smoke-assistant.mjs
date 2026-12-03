import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import electron from "electron";
const root = mkdtempSync(path.join(tmpdir(), "goga-assistant-smoke-"));
for (const dir of ["home", "profile", "temp"]) mkdirSync(path.join(root, dir));
await build({
  entryPoints: ["scripts/assistant-smoke/renderer.tsx"],
  bundle: true,
  platform: "browser",
  jsx: "automatic",
  outfile: path.join(root, "screen.js"),
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".woff2": "dataurl", ".woff": "dataurl" },
});
writeFileSync(
  path.join(root, "index.html"),
  '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src data:; font-src data:"><link rel="stylesheet" href="screen.css"></head><body><div id="root"></div><script src="screen.js"></script></body></html>',
);
const result = spawnSync(
  electron,
  [path.resolve("scripts/assistant-smoke/main.cjs")],
  {
    stdio: "inherit",
    timeout: 60000,
    env: {
      PATH: process.env.PATH,
      LANG: "en_US.UTF-8",
      HOME: path.join(root, "home"),
      TMPDIR: path.join(root, "temp"),
      ASSIST_SMOKE_DIR: root,
    },
  },
);
if (result.error) console.error(result.error.message);
console.log("Synthetic profile and screenshots:", root);
process.exitCode =
  result.status === 0 &&
  ["920-ru", "1100-ru", "1440-en"].every((l) =>
    existsSync(path.join(root, "verified-" + l + ".png")),
  )
    ? 0
    : 1;
