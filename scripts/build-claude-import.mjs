// Local private preparation only. Do not redistribute this directory.
import { build, version } from "esbuild";
import { copyFile, mkdir, realpath, readFile, lstat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import path from "node:path";
export async function buildPrivateClaudeImport(project, staged) {
  if (version !== "0.25.12")
    throw Error(
      "Use the checked-in npm lockfile to prepare the private runtime.",
    );
  const runtime = await realpath(staged);
  const out = path.join(
    project,
    "dist-electron",
    "assistant-private-import",
    "Claude-0.3.330",
  );
  await mkdir(out, { recursive: true, mode: 0o700 });
  if ((await realpath(out)) !== out)
    throw Error("Invalid private preparation path.");
  const entry = path.join(out, "adapter.mjs"),
    bin = path.join(out, "claude");
  for (const p of [entry, bin]) {
    const st = await lstat(p).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (st && (!st.isFile() || st.nlink !== 1 || (await realpath(p)) !== p))
      throw Error("Unexpected output file.");
  }
  await build({
    absWorkingDir: runtime,
    entryPoints: [
      "node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js",
    ],
    platform: "node",
    bundle: true,
    format: "esm",
    target: "node22",
    packages: "bundle",
    banner: {
      js: 'import { createRequire as gogaRequire } from "node:module"; const require=gogaRequire(import.meta.url);',
    },
    outfile: entry,
    minify: true,
    legalComments: "inline",
    charset: "ascii",
  });
  await copyFile(
    path.join(
      runtime,
      "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
    ),
    bin,
  );
  const sum = async (file) => {
    const h = createHash("sha256");
    for await (const chunk of createReadStream(file)) h.update(chunk);
    return h.digest("hex");
  };
  const manifest = JSON.parse(
    await readFile(
      new URL(
        "../resources/assistant/distributions/private-claude.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const actual = await Promise.all([sum(entry), sum(bin)]);
  if (actual.some((sha, i) => sha !== manifest.files[i].sha256))
    throw Error(
      "This locally built runtime does not match the supported version.",
    );
  console.log("Private Claude import folder (not for redistribution):", out);
  return actual;
}
