// Opt-in N5 only. Builds a disposable harness; never imports the product entry.
import { build } from "esbuild";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import electron from "electron";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const file of [
  "dist/index.html",
  "dist-electron/preload.cjs",
  "dist-electron/afm-preload.cjs",
])
  if (!existsSync(path.join(repo, file)))
    throw Error(`Build the product first: missing ${file}`);
const parent = path.join(repo, "work/notifications-acceptance");
mkdirSync(parent, { recursive: true });
const root = mkdtempSync(path.join(parent, "run-"));
for (const name of ["home", "tmp"])
  mkdirSync(path.join(root, name), { mode: 0o700 });
// DashboardViews resolves the production AFM preload beside its bundled main.
copyFileSync(
  path.join(repo, "dist-electron/afm-preload.cjs"),
  path.join(root, "afm-preload.cjs"),
);
await build({
  absWorkingDir: repo,
  entryPoints: ["scripts/notifications-ui-acceptance.ts"],
  outfile: path.join(root, "harness.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
});
// Allowlist, not a copy of the user's environment: no injection flags, secrets,
// real config HOME, Goga, Git credentials, proxies, or automatic launch hooks.
const env = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HOME: path.join(root, "home"),
  TMPDIR: path.join(root, "tmp"),
  XDG_CONFIG_HOME: path.join(root, "home/.config"),
  XDG_CACHE_HOME: path.join(root, "home/.cache"),
  LANG: "ru_RU.UTF-8",
  GOGA_NOTIFICATIONS_QA: root,
  GOGA_NOTIFICATIONS_REPO: repo,
};
writeFileSync(path.join(parent, "latest.txt"), `${root}\n`);
const result = spawnSync(electron, [path.join(root, "harness.cjs")], {
  cwd: repo,
  env,
  stdio: "inherit",
  timeout: 90_000,
  killSignal: "SIGTERM",
});
const receipt = path.join(root, "RESULT.json");
const report = existsSync(receipt)
  ? JSON.parse(readFileSync(receipt, "utf8"))
  : null;
const diagnostic = report
  ? `phase=${report.phase ?? "unknown"}; elapsedMs=${report.elapsedMs}; errors=${JSON.stringify(report.errors)}`
  : "receipt missing";
if (result.error)
  throw Error(
    `N5 child failed or exceeded its 90 s budget: ${root}; ${diagnostic}`,
    { cause: result.error },
  );
if (result.status !== 0 || !report)
  throw Error(
    `N5 incomplete: ${root}; status=${result.status}; signal=${result.signal}; ${diagnostic}`,
  );
if (!report.passed) throw Error(`N5 failed: ${root}; ${diagnostic}`);
console.log(
  JSON.stringify({
    passed: true,
    root,
    states: report.states.length,
    elapsedMs: report.elapsedMs,
  }),
);
