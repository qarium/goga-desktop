// Qualification only. Build a narrow modification of the pinned MIT fwcd source;
// the Kotlin compiler and its dependency jars are from the verified server ZIP.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
export async function buildRootsCandidate(server, work, jdk, sourceArchive) {
  const archive = await readFile(sourceArchive);
  if (
    digest(archive) !==
    "4cb346f989ef114f6073cb9401968a7dd27eb5cd96993fa6856203610a13f96e"
  )
    throw Error("Unexpected fwcd source archive");
  const dir = await mkdtemp(path.join(work, "compile-roots-"));
  const sources = [];
  for (const [module, name, expected, patch] of [
    [
      "shared",
      "SourceExclusions",
      "df1100fb00de2d035e26a6138a8e9c11e286e1ccc8ef7fd367e471371fdecd9d",
      "source-roots.patch",
    ],
    [
      "server",
      "SourcePath",
      "efba851364ddb425b0da9de4b5a0803db8d32cdcbcea322ad3d77cea8f191447",
      "source-revision.patch",
    ],
  ]) {
    const entry =
      "kotlin-language-server-1.3.13/" +
      module +
      "/src/main/kotlin/org/javacs/kt/" +
      name +
      ".kt";
    const source = execFileSync("/usr/bin/tar", ["-xOf", sourceArchive, entry]);
    if (digest(source) !== expected)
      throw Error("Unexpected fwcd source: " + name);
    const kt = path.join(dir, name + ".kt");
    await writeFile(kt, source);
    execFileSync("/usr/bin/patch", [
      "--batch",
      "-i",
      fileURLToPath(new URL(patch, import.meta.url)),
      kt,
    ]);
    sources.push(kt);
  }
  const lib = path.join(server, "lib"),
    jars = (await readdir(lib))
      .filter((p) => p.endsWith(".jar"))
      .sort()
      .map((p) => path.join(lib, p))
      .join(path.delimiter);
  const overlay = path.join(lib, "goga-navigation-source-roots.jar");
  execFileSync(
    path.join(jdk, "bin/java"),
    [
      "-Duser.home=" + dir,
      "-cp",
      jars,
      "org.jetbrains.kotlin.cli.jvm.K2JVMCompiler",
      "-jvm-target",
      "17",
      "-no-reflect",
      "-no-stdlib",
      "-cp",
      jars,
      "-Xfriend-paths=" +
        path.join(lib, "server-1.3.13.jar") +
        "," +
        path.join(lib, "shared-1.3.13.jar"),
      ...sources,
      "-d",
      overlay,
    ],
    { cwd: dir, timeout: 120000 },
  );
  const launcher = path.join(server, "bin/kotlin-language-server");
  const script = await readFile(launcher, "utf8");
  if (!script.includes("CLASSPATH=$APP_HOME/lib/server-1.3.13.jar:"))
    throw Error("Unexpected classpath");
  await writeFile(
    launcher,
    script.replace(
      "CLASSPATH=$APP_HOME/lib/server-1.3.13.jar:",
      "CLASSPATH=$APP_HOME/lib/goga-navigation-source-roots.jar:$APP_HOME/lib/server-1.3.13.jar:",
    ),
  );
}
