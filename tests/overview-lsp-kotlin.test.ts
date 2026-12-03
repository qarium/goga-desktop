import { describe, expect, it } from "vitest";
import path from "node:path";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  selectKotlinSource,
  kotlinBuildStamp,
} from "../src/host/navigation/kotlin/model";
describe("select a prepared Gradle/JVM source set", () => {
  const root = "/fixture";
  const a = "/fixture/app/custom/main",
    t = "/fixture/app/src/test",
    l = "/fixture/lib/src/main",
    other = "/fixture/unrelated/src/main";
  const row = (id: string, roots: string[], visible: string[]) => ({
    id,
    roots,
    visible,
    classpath: ["/cache/kotlin-stdlib-2.1.jar"],
  });
  const rows = [
    row(":app/main", [a], [a, l]),
    row(":app/test", [t], [t, a, l]),
    row(":lib/main", [l], [l]),
    row(":other/main", [other], [other]),
  ];
  it("uses actual source sets for both source/hidden targets; main cannot see test or unrelated", () => {
    const m = selectKotlinSource(root, "app/custom/main/A.kt", rows),
      tt = selectKotlinSource(root, "app/src/test/T.kt", rows);
    expect(m.id).toBe(":app/main");
    expect(m.documentVisible("lib/src/main/L.kt")).toBe(true);
    expect(m.documentVisible("app/src/test/T.kt")).toBe(false);
    expect(m.documentVisible("unrelated/src/main/O.kt")).toBe(false);
    expect(tt.id).toBe(":app/test");
    expect(tt.documentVisible("app/custom/main/A.kt")).toBe(true);
    for (const p of [
      "../fixture/app/custom/main/A.kt",
      "app/custom/main/O.kt/../A.kt",
      "/fixture/app/custom/main/A.kt",
      "app/custom/main2/A.kt",
    ])
      expect(m.documentVisible(p)).toBe(false);
  });
  it("refuses projects/files without an exact unambiguous and confined model", () => {
    for (const [p, model] of [
      ["build.gradle.kts", rows],
      ["../A.kt", rows],
      ["app/custom/main/A.kt", [...rows, row(":ambiguous/main", [a], [a])]],
      ["app/custom/main/A.kt", [row(":app/main", [a], [a, "/outside"])]],
      ["app/custom/main/A.kt", [row(":app/main", [a], [a, "/fixture"])]],
      ["app/custom/main/A.kt", [{ ...rows[0], classpath: [] }]],
      ["app/custom/main/A.kt", [{ ...rows[0], unavailable: true }]],
    ] as const)
      expect(() => selectKotlinSource(root, p, model)).toThrow();
  });
  it("invalidates after an on-disk build-config edit, not ordinary source edits", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "kotlin-stamp-")),
    );
    try {
      await mkdir(path.join(root, "module"));
      await writeFile(path.join(root, "module/build.gradle.kts"), "old");
      const actualInputs = {
        projectDirs: [root, path.join(root, "module")],
        inputs: [],
      };
      const start = await kotlinBuildStamp(root, actualInputs);
      await writeFile(path.join(root, "module/A.kt"), "new");
      expect(await kotlinBuildStamp(root, actualInputs)).toBe(start);
      await writeFile(path.join(root, "module/build.gradle.kts"), "new");
      expect(await kotlinBuildStamp(root, actualInputs)).not.toBe(start);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("locally prepared project tools", () => {
  it("uses the exact installed wrapper URL bucket, not an arbitrary matching gradle binary", async () => {
    const { preparedGradleHome } =
      await import("../src/host/navigation/kotlin/model");
    const temp = await realpath(
      await mkdtemp(path.join(tmpdir(), "kotlin-wrapper-")),
    );
    const root = path.join(temp, "project"),
      gh = path.join(temp, "user"),
      dir = path.join(root, "gradle/wrapper");
    try {
      const url =
        "https\\://services.gradle.org/distributions/gradle-8.12-bin.zip";
      const bucket = path.join(
        gh,
        "wrapper/dists/gradle-8.12-bin/cetblhg4pflnnks72fxwobvgv",
      );
      const dist = path.join(bucket, "gradle-8.12"),
        props = path.join(dir, "gradle-wrapper.properties");
      await mkdir(dir, { recursive: true });
      await mkdir(path.join(dist, "bin"), { recursive: true });
      await mkdir(path.join(dist, "lib"));
      await writeFile(path.join(dist, "bin/gradle"), "#!/bin/sh\nexit 66\n", {
        mode: 0o700,
      });
      await writeFile(
        path.join(dist, "lib/gradle-launcher-8.12.jar"),
        "fixture",
      );
      await writeFile(props, "distributionUrl=" + url + "\n");
      await expect(
        preparedGradleHome(root, { GRADLE_USER_HOME: gh }),
      ).rejects.toMatchObject({ code: "kotlin-gradle-unavailable" });
      await writeFile(path.join(bucket, "gradle-8.12-bin.zip.ok"), "");
      expect(await preparedGradleHome(root, { GRADLE_USER_HOME: gh })).toBe(
        dist,
      );
      for (const contents of [
        "distributionUrl=https://mirror.example/gradle-8.12-bin.zip",
        "distributionUrl=" + url + "\ndistributionBase=PROJECT",
        "distributionUrl=" + url + "\ndistributionUrl=" + url,
      ]) {
        await writeFile(props, contents);
        await expect(
          preparedGradleHome(root, { GRADLE_USER_HOME: gh }),
        ).rejects.toMatchObject({ code: "kotlin-gradle-unavailable" });
      }
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
  it("requires a real JDK 17+; JAVA_HOME takes priority over system discovery", async () => {
    const { preparedJavaHome } =
      await import("../src/host/navigation/kotlin/model");
    const home = await realpath(
      await mkdtemp(path.join(tmpdir(), "kotlin-jdk-")),
    );
    let probes = 0;
    const locate = async () => {
      probes++;
      return home;
    };
    try {
      await mkdir(path.join(home, "bin"));
      await writeFile(path.join(home, "bin/java"), "fixture", { mode: 0o700 });
      await writeFile(path.join(home, "release"), 'JAVA_VERSION="11.0.2"\n');
      await expect(
        preparedJavaHome({ JAVA_HOME: home }, locate),
      ).rejects.toMatchObject({ code: "kotlin-jdk-unavailable" });
      expect(probes).toBe(0);
      await writeFile(path.join(home, "release"), 'JAVA_VERSION="21.0.10"\n');
      await writeFile(path.join(home, "bin/javac"), "", { mode: 0o700 });
      expect(await preparedJavaHome({ JAVA_HOME: home }, locate)).toBe(home);
      expect(probes).toBe(0);
      expect(await preparedJavaHome({}, locate)).toBe(home);
      expect(probes).toBe(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
