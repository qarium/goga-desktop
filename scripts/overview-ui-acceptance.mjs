import { build } from "esbuild";
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import electron from "electron";
const parent = path.resolve("work/overview-acceptance");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(path.join(parent, "run-"));
mkdirSync(path.join(root, "home"));
await build({
  entryPoints: ["scripts/overview-ui-preload.ts"],
  outfile: path.join(parent, "preload.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
});
await build({
  entryPoints: ["scripts/overview-ui-acceptance.ts"],
  outfile: path.join(root, "harness.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
});
const env = {
  ...process.env,
  HOME: path.join(root, "home"),
  GOGA_OVERVIEW_QA: root,
};
delete env.ELECTRON_RUN_AS_NODE;
const result = spawnSync(electron, [path.join(root, "harness.cjs")], {
  env,
  stdio: "inherit",
  timeout: 90000,
});
if (result.error) throw result.error;
if (result.status !== 0 || !existsSync(path.join(root, "RESULT.json")))
  throw Error(
    "Overview acceptance incomplete: " +
      root +
      " status=" +
      result.status +
      " signal=" +
      result.signal,
  );
const report = JSON.parse(readFileSync(path.join(root, "RESULT.json"), "utf8"));
if (!report.passed) throw Error("Overview acceptance failed");
