// Build-time only: no downloads, package scripts or mutable package resolution at app startup.
import { spawnSync } from "node:child_process";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const project = fileURLToPath(new URL("../", import.meta.url)),
  dest = path.join(project, "dist-electron", "assistant-runtimes");
const privateClaude = process.argv.includes("--private-claude");
if (
  process.argv
    .slice(2)
    .some((s) => !["--private-claude", "--offline"].includes(s))
)
  throw Error("Unknown staging option.");
if (process.platform !== "darwin")
  throw Error("Native macOS staging required.");
await mkdir(dest, { recursive: true, mode: 0o700 });
if ((await realpath(dest)) !== dest) throw Error("Unexpected staging path.");
if (process.arch !== "arm64") {
  console.info("Additional adapters are qualified only on macOS arm64.");
  process.exit(0);
}
for (const agent of privateClaude ? ["claude"] : ["codex", "opencode"]) {
  const out = path.join(dest, agent),
    source = path.join(
      project,
      "resources",
      "assistant",
      "distributions",
      agent,
    );
  const temp = await mkdtemp(path.join(dest, ".stage-" + agent + "-"));
  try {
    const lock = JSON.parse(
      await readFile(path.join(source, "package-lock.json"), "utf8"),
    );
    for (const [key, row] of Object.entries(lock.packages)) {
      if (!key) continue;
      if (
        !/^https:\/\/registry\.npmjs\.org\//.test(row.resolved ?? "") ||
        !/^sha512-[a-zA-Z0-9+/]+=*$/.test(row.integrity ?? "")
      )
        throw Error("Unpinned npm artifact.");
    }
    for (const name of ["package.json", "package-lock.json"])
      await copyFile(path.join(source, name), path.join(temp, name));
    if (agent === "opencode")
      await copyFile(path.join(source, "LICENSE"), path.join(temp, "LICENSE"));
    const res = spawnSync(
      "npm",
      [
        "ci",
        "--ignore-scripts",
        "--no-bin-links",
        "--no-audit",
        "--no-fund",
        "--omit=dev",
        "--registry=https://registry.npmjs.org",
        ...(process.argv.includes("--offline") ? ["--offline"] : []),
      ],
      { cwd: temp, stdio: "inherit", shell: false },
    );
    if (res.status !== 0)
      throw Error("Could not prepare pinned " + agent + " distribution.");
    // Remove only the generated directory for this single adapter.
    const previous = await lstat(out).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (previous) {
      if (
        !previous.isDirectory() ||
        previous.isSymbolicLink() ||
        (await realpath(out)) !== out
      )
        throw Error("Unexpected previous runtime.");
      await rm(out, { recursive: true });
    }
    await rename(temp, out);
    if (privateClaude)
      await (
        await import("./build-claude-import.mjs")
      ).buildPrivateClaudeImport(project.replace(/\/$/, ""), out);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
