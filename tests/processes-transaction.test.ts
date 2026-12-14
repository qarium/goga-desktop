import { it, expect, afterEach } from "vitest";
import {
  realpath,
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  applyProcessTransaction,
  recoverProcessTransaction,
} from "../src/host/process-transaction";
import { readProjectDocument } from "../src/host/project-documents";
const temps: string[] = [];
afterEach(async () => {
  await Promise.all(
    temps.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  );
});
async function fixture() {
  const temp = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "goga-process-tx-")),
  );
  temps.push(temp);
  const root = path.join(temp, "topic"),
    state = path.join(temp, "desktop");
  const changes = await Promise.all(
    (["pipeline", "workflow"] as const).map(async (kind) => {
      const target = { kind, name: "demo" };
      const dir = path.join(root, ".goga", kind + "s");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "demo.yml"), kind + " old\n");
      return {
        target,
        version: (await readProjectDocument(root, target)).version,
        text: kind + " new\n",
      };
    }),
  );
  const texts = () =>
    Promise.all(
      changes.map((c) =>
        readFile(
          path.join(root, ".goga", c.target.kind + "s", "demo.yml"),
          "utf8",
        ),
      ),
    );
  return { root, state, changes, texts };
}
it("applies one checked change set and clears its journal", async () => {
  const f = await fixture();
  await applyProcessTransaction(f.root, f.state, f.changes, async () => {});
  expect(await f.texts()).toEqual(["pipeline new\n", "workflow new\n"]);
  await recoverProcessTransaction(f.root, f.state, async () => {});
  expect(await f.texts()).toEqual(["pipeline new\n", "workflow new\n"]);
});
it("rejects stale input before touching another file", async () => {
  const f = await fixture();
  f.changes[1]!.version = "stale";
  await expect(
    applyProcessTransaction(f.root, f.state, f.changes, async () => {}),
  ).rejects.toThrow();
  expect(await f.texts()).toEqual(["pipeline old\n", "workflow old\n"]);
});
it("restores interrupted writes on reopen, without overwriting a concurrent edit", async () => {
  const f = await fixture();
  const child = await import("node:child_process");
  const module = path.resolve("src/host/process-transaction.ts");
  // Crash a real subprocess between publications, not a catch/finally path.
  const esbuild = await import("esbuild");
  const worker = path.join(f.state, "worker.cjs");
  await mkdir(f.state, { recursive: true });
  await esbuild.build({
    stdin: {
      contents: `const {applyProcessTransaction}=require(${JSON.stringify(module)});const f=JSON.parse(process.argv[2]);applyProcessTransaction(f.root,f.state,f.changes,async()=>{},()=>process.exit(42)).catch(()=>process.exit(7));`,
      resolveDir: process.cwd(),
    },
    platform: "node",
    format: "cjs",
    bundle: true,
    outfile: worker,
    logLevel: "silent",
  });
  expect(
    child.spawnSync(process.execPath, [worker, JSON.stringify(f)]).status,
  ).toBe(42);
  expect(await f.texts()).toEqual(["pipeline new\n", "workflow old\n"]);
  await writeFile(path.join(f.root, ".goga/workflows/demo.yml"), "agent edit");
  await recoverProcessTransaction(f.root, f.state, async () => {});
  expect(await f.texts()).toEqual(["pipeline old\n", "agent edit"]);
});

it("rolls back a published creation on failure, then saves new and existing sources together without clobbering", async () => {
  const f = await fixture();
  const fresh = {
    target: { kind: "workflow", name: "brand-new" } as const,
    version: "missing",
    text: "new workflow",
  };
  const readNew = () => readProjectDocument(f.root, fresh.target);
  let publications = 0;
  await expect(
    applyProcessTransaction(
      f.root,
      f.state,
      [fresh, ...f.changes],
      async () => {},
      () => {
        if (++publications === 2) throw Error("interrupted");
      },
    ),
  ).rejects.toThrow("interrupted");
  expect((await readNew()).exists).toBe(false);
  expect(await f.texts()).toEqual(["pipeline old\n", "workflow old\n"]);
  for (const c of f.changes)
    c.version = (await readProjectDocument(f.root, c.target)).version;
  const result = await applyProcessTransaction(
    f.root,
    f.state,
    [fresh, ...f.changes],
    async () => {},
  );
  expect(result.map((d) => d.text)).toEqual([
    "new workflow",
    "pipeline new\n",
    "workflow new\n",
  ]);
  await expect(
    applyProcessTransaction(f.root, f.state, [fresh], async () => {}),
  ).rejects.toThrow(/brand-new/);
  expect((await readNew()).text).toBe(fresh.text);
});

it("validates the entire batch before replacing a valid file if a hidden profile is invalid", async () => {
  const f = await fixture();
  const bad = {
    target: { kind: "profile", name: "invalid" } as const,
    version: "missing",
    text: "map: [",
  };
  await expect(
    applyProcessTransaction(
      f.root,
      f.state,
      [...f.changes, bad],
      async () => {},
    ),
  ).rejects.toThrow(/invalid.yml/);
  for (const c of f.changes)
    expect((await readProjectDocument(f.root, c.target)).version).toBe(
      c.version,
    );
});

it("restores original bytes even when a profile was being repaired from invalid YAML", async () => {
  const f = await fixture();
  const target = { kind: "profile", name: "repair" } as const;
  const dir = path.join(f.root, ".goga/profiles");
  await mkdir(dir);
  const original = "broken: [\n";
  await writeFile(path.join(dir, "repair.yml"), original);
  const previous = await readProjectDocument(f.root, target);
  const repair = { target, version: previous.version, text: "fixed: true\n" };
  await expect(
    applyProcessTransaction(
      f.root,
      f.state,
      [repair, ...f.changes],
      async () => {},
      () => {
        throw Error("stop");
      },
    ),
  ).rejects.toThrow("stop");
  expect((await readProjectDocument(f.root, target)).text).toBe(original);
});

it("preserves a concurrent edit to a newly created file when aborting the rest of the batch", async () => {
  const f = await fixture();
  const fresh = {
    target: { kind: "pipeline", name: "brand-new" } as const,
    version: "missing",
    text: "written by desktop",
  };
  const file = path.join(f.root, ".goga/pipelines/brand-new.yml");
  let created = false,
    aborted = false;
  await expect(
    applyProcessTransaction(
      f.root,
      f.state,
      [fresh, ...f.changes],
      async () => {
        if (created && !aborted) {
          aborted = true;
          await writeFile(file, "concurrent edit");
          throw Error("interrupted");
        }
      },
      () => {
        created = true;
      },
    ),
  ).rejects.toThrow("interrupted");
  expect(await readFile(file, "utf8")).toBe("concurrent edit");
  expect(await f.texts()).toEqual(["pipeline old\n", "workflow old\n"]);
});

it("does not acknowledge the batch when another writer replaces an earlier member before commit", async () => {
  const f = await fixture();
  const { writeFileSync } = await import("node:fs");
  let publications = 0;
  await expect(
    applyProcessTransaction(
      f.root,
      f.state,
      f.changes,
      async () => {},
      () => {
        if (++publications === 2)
          writeFileSync(
            path.join(f.root, ".goga/pipelines/demo.yml"),
            "external",
          );
      },
    ),
  ).rejects.toThrow(/pipelines\/demo.yml/);
  expect(await f.texts()).toEqual(["external", "workflow old\n"]);
});
