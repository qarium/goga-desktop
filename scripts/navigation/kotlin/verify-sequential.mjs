// Exercise the order users actually take: F12 → open/edit target → Back/F12.
// A first request that only *starts* with a dirty target is insufficient.
import { realpath, mkdtemp, rm, readFile } from "node:fs/promises";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { fixtures } from "../fixtures.mjs";
import { probe } from "../qualify.mjs";
import { resolveKotlinSource } from "../../../src/host/navigation/kotlin/model.ts";
export async function verifySequential({ assets }) {
  assets = await realpath(assets);
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-kotlin-edited-")),
  );
  const base = fixtures.find((f) => f.name === "gradle-overloaded-alias");
  const target = base.queries[0][2],
    original = base.files[target];
  const draft = "// first unsaved insertion\n// 🦊 second line\n" + original;
  const edited = "// third unsaved insertion\n" + draft;
  const q = base.queries[0];
  const f = {
    ...base,
    name: "previously-compiled-target-edit",
    drafts: {},
    queries: [
      q,
      [q[0], q[1], q[2], q[3] + 2, q[4]],
      [q[0], q[1], q[2], q[3] + 3, q[4]],
      q,
    ],
  };
  f.prepare = async ({ root, home, env }) => {
    const m = await resolveKotlinSource({
      root,
      relativeSource: f.source,
      assets,
      cache: path.join(home, "visit"),
      env: process.env,
    });
    Object.assign(env, m.environment);
    f.sandboxProfile = m.sandboxProfile;
  };
  f.beforeQuery = async ({ conn, root, index }) => {
    if (!index) return;
    const uri = pathToFileURL(path.join(root, target)).href;
    const text = index === 1 ? draft : index === 2 ? edited : original;
    f.drafts[target] = text;
    if (index === 1)
      await conn.sendNotification("textDocument/didOpen", {
        textDocument: { uri, languageId: "kotlin", version: 1, text },
      });
    else if (index === 2)
      await conn.sendNotification("textDocument/didChange", {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text }],
      });
    else
      await conn.sendNotification("textDocument/didClose", {
        textDocument: { uri },
      });
  };
  const previous = process.env.NAVIGATION_KOTLIN_CANDIDATE;
  try {
    process.env.NAVIGATION_KOTLIN_CANDIDATE = path.join(
      assets,
      "server/bin/kotlin-language-server",
    );
    const actual = await probe(f, assets, work);
    assert.equal(
      await readFile(path.join(work, f.name, target), "utf8"),
      original,
    );
    return {
      ...actual,
      arch: process.arch,
      packaged: false,
      sourceUnchanged: true,
    };
  } finally {
    if (previous === undefined) delete process.env.NAVIGATION_KOTLIN_CANDIDATE;
    else process.env.NAVIGATION_KOTLIN_CANDIDATE = previous;
    await rm(work, { force: true, recursive: true });
  }
}
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  const r = await verifySequential({
    assets: process.env.NAVIGATION_KOTLIN_ASSETS,
  });
  console.log(JSON.stringify(r, null, 2));
  if (!r.pass) process.exitCode = 1;
}
