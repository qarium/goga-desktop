// Local qualification only. The outer package gate must reject release/DMG
// output with these resources until notice and native-signing review is complete.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRootsCandidate } from "./build-roots-candidate.mjs";
const here = path.dirname(fileURLToPath(import.meta.url));
export const kotlinInputs = {
  archive: "4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2",
  sourceArchive:
    "4cb346f989ef114f6073cb9401968a7dd27eb5cd96993fa6856203610a13f96e",
};
async function verify(file, expected) {
  if (!path.isAbsolute(file ?? ""))
    throw Error("A local pinned Kotlin archive is required");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== expected)
    throw Error("Unexpected Kotlin archive hash");
}
export async function stageKotlin({
  destination,
  archive,
  sourceArchive,
  javaHome,
}) {
  await Promise.all([
    verify(archive, kotlinInputs.archive),
    verify(sourceArchive, kotlinInputs.sourceArchive),
  ]);
  if (!path.isAbsolute(destination) || !path.isAbsolute(javaHome))
    throw Error("Absolute destination/JDK required");
  const work = await mkdtemp(path.join(tmpdir(), "goga-fwcd-stage-"));
  try {
    const server = path.join(work, "server");
    execFileSync("/usr/bin/unzip", ["-q", archive, "-d", work]);
    await buildRootsCandidate(
      server,
      work,
      await realpath(javaHome),
      sourceArchive,
    );
    await mkdir(destination, { recursive: true });
    if ((await readdir(destination)).length)
      throw Error("Kotlin staging destination must be empty");
    await cp(server, path.join(destination, "server"), { recursive: true });
    for (const name of ["model.init.gradle", "config"])
      await cp(path.join(here, name), path.join(destination, name), {
        recursive: true,
      });
    const notices = path.join(destination, "notices");
    await mkdir(notices);
    for (const name of [
      "fwcd-MIT.txt",
      "source-roots.patch",
      "source-revision.patch",
      "decision.md",
    ])
      await cp(path.join(here, name), path.join(notices, name));
    for (const name of [
      "fernflower-license.txt",
      "gradle-kotlin-dsl-tooling-models-0.11.0-license.txt",
    ])
      await writeFile(
        path.join(notices, name),
        execFileSync("/usr/bin/tar", [
          "-xOf",
          sourceArchive,
          "kotlin-language-server-1.3.13/server/lib/" + name,
        ]),
      );
    await cp(
      path.join(server, "licenseReport.html"),
      path.join(notices, "upstream-licenseReport.html"),
    );
    await writeFile(
      path.join(notices, "QUALIFICATION-ONLY.txt"),
      "Not for redistribution. Native JAR members and dependency source/notice closure have not been approved. No JDK bundled.\n",
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
