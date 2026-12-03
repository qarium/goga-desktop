import {
  stageKotlinNative,
  checkKotlinNative,
  kotlinNatives,
} from "./kotlin-native.mjs";
// The JVM candidate is not approved for redistribution. This independent sealed
// overlay is never an input to a normal stage, a release target or CI signing.
import { createHash } from "node:crypto";
import path from "node:path";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stageRoot, treeDigest } from "./package.mjs";
const project = fileURLToPath(new URL("../../", import.meta.url));
const reason =
  "Kotlin candidate is restricted to an explicitly opted-in local directory build; never distribute this app.";
export function assertLocalKotlinBuild(context, env = process.env) {
  if (
    env.GOGA_BUILD_NAVIGATION !== "1" ||
    env.GOGA_LOCAL_KOTLIN_CANDIDATE !== "1" ||
    env.CI ||
    env.GITHUB_ACTIONS ||
    /release|publish/i.test(env.npm_lifecycle_event ?? "") ||
    !Array.isArray(context.targets) ||
    !context.targets.every((t) => t.name === "dir")
  )
    throw Error(reason);
}
const stagePath = (project, arch) =>
  path.join(path.dirname(stageRoot(project, arch)), ".local-only-kotlin", arch);
async function recipeDigest() {
  const dir = fileURLToPath(new URL("kotlin/", import.meta.url)),
    sha = createHash("sha256");
  // Qualification reports/scripts do not alter a verified executable. Bind every
  // input that affects the payload (including the decision notice copied into it).
  for (const name of [
    "stage.mjs",
    "build-roots-candidate.mjs",
    "source-roots.patch",
    "source-revision.patch",
    "model.init.gradle",
    "config/kotlin-language-server/classpath",
    "fwcd-MIT.txt",
    "decision.md",
  ]) {
    sha.update(name).update(await readFile(path.join(dir, name)));
  }
  sha.update(await readFile(new URL("kotlin-native.mjs", import.meta.url)));
  return sha.digest("hex");
}
async function checkFiles(dir) {
  for (const name of [
    "server/bin/kotlin-language-server",
    "model.init.gradle",
    "config/kotlin-language-server/classpath",
    "server/lib/goga-navigation-source-roots.jar",
    "LOCAL-QUALIFICATION-ONLY.txt",
  ]) {
    if (!(await lstat(path.join(dir, name))).isFile())
      throw Error("Missing Kotlin candidate component: " + name);
  }
}
export async function stageLocalKotlin(env = process.env) {
  assertLocalKotlinBuild({ targets: [] }, env);
  if (process.platform !== "darwin" || !["arm64", "x64"].includes(process.arch))
    throw Error(reason);
  const input = (key) => {
    const v = env[key];
    if (!v || !path.isAbsolute(v))
      throw Error("Provide the absolute path for " + key);
    return v;
  };
  const { stageKotlin } = await import("./kotlin/stage.mjs");
  const out = stagePath(project, process.arch);
  await mkdir(path.dirname(out), { recursive: true });
  const work = await mkdtemp(path.join(path.dirname(out), ".staging-"));
  try {
    await stageKotlin({
      destination: work,
      archive: input("NAVIGATION_KOTLIN_ARCHIVE"),
      sourceArchive: input("NAVIGATION_KOTLIN_SOURCE_ARCHIVE"),
      javaHome: input("JAVA_HOME"),
    });
    await writeFile(
      path.join(work, "LOCAL-QUALIFICATION-ONLY.txt"),
      reason + "\n",
      { flag: "wx" },
    );
    await stageKotlinNative(work, process.arch);
    const jni = await checkKotlinNative(work, input("JAVA_HOME"));
    await writeFile(
      path.join(work, "notices/JVM-NATIVE-PROOF.json"),
      JSON.stringify(jni, null, 2) + "\n",
    );
    await checkFiles(work);
    const record = {
      arch: process.arch,
      scope: "local-only",
      inputs: await recipeDigest(),
      sha256: await treeDigest(work),
    };
    if (
      await lstat(out).catch((e) => {
        if (e.code === "ENOENT") return null;
        throw e;
      })
    ) {
      const previous = JSON.parse(await readFile(out + ".json", "utf8"));
      if (
        previous.scope !== "local-only" ||
        previous.arch !== process.arch ||
        previous.sha256 !== (await treeDigest(out))
      )
        throw Error("Refusing to replace unknown Kotlin resources");
      await rm(out, { recursive: true });
    }
    await rename(work, out);
    await writeFile(out + ".json", JSON.stringify(record, null, 2) + "\n");
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
export async function copyLocalKotlin(context, app) {
  assertLocalKotlinBuild(context);
  const root = stagePath(context.packager.projectDir, process.arch),
    dest = path.join(app, "Contents/Resources/navigation-runtimes/kotlin");
  const data = JSON.parse(await readFile(root + ".json", "utf8"));
  if (
    data.scope !== "local-only" ||
    data.arch !== process.arch ||
    data.inputs !== (await recipeDigest()) ||
    data.sha256 !== (await treeDigest(root))
  )
    throw Error("Unverified or stale Kotlin candidate");
  await checkFiles(root);
  await cp(root, dest, { recursive: true, force: false, errorOnExist: true });
  if ((await treeDigest(dest)) !== data.sha256)
    throw Error("Packaged Kotlin candidate differs from verified staging");
  return kotlinNatives.map((n) => path.join(dest, "native", n));
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  await stageLocalKotlin();
