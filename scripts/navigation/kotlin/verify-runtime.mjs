// Native Node 24 qualification of the staged resources AND the actual host model.
// This intentionally does not use the canned fixture-only Gradle exporter.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveKotlinSource } from "../../../src/host/navigation/kotlin/model.ts";
import { fixtures } from "../fixtures.mjs";

export async function verifyKotlinRuntime({ assets, drafts = true, probe }) {
  assets = await realpath(assets);
  // Fixture qualification must not use or modify an unsuspecting developer's Gradle home.
  if (
    !process.env.GRADLE_USER_HOME ||
    !path.isAbsolute(process.env.GRADLE_USER_HOME)
  )
    throw Error(
      "Provide a pre-provisioned disposable fixture GRADLE_USER_HOME",
    );

  const base = fixtures.find((f) => f.name === "gradle-overloaded-alias");
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-kotlin-runtime-")),
  );
  const other = "other/src/main/kotlin/Other.kt",
    test = "app/src/test/kotlin/CallerTest.kt",
    libTest = "lib/src/test/kotlin/LibTest.kt",
    target = base.queries[0][2],
    convention = "config-tools/convention.gradle";
  const files = {
    ...base.files,
    "gradle/wrapper/gradle-wrapper.properties":
      "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.12-bin.zip\n",
    "settings.gradle.kts":
      base.files["settings.gradle.kts"] + 'include(":other")\n',
    "app/build.gradle.kts":
      base.files["app/build.gradle.kts"] +
      'apply(from = rootProject.file("' +
      convention +
      '"))\n',
    [convention]: "// No additional compile dependencies.\n",
    [target]: base.files[target] + "fun internalExample()=true\n",
    [test]: "package caller\nfun sourceSetTest()=a()\n",
    [libTest]: "package tests\nfun libraryPrivate()=false\n",
    "other/build.gradle.kts": base.files["lib/build.gradle.kts"],
    [other]: "package shared\nfun deliver(value: String)=value.uppercase()\n",
    [base.source]:
      base.files[base.source] + "fun notInMain() = tests.libraryPrivate()\n",
  };
  const fixture = {
    ...base,
    files,
    drafts: drafts
      ? { [target]: "// Hidden editor draft: 🦊\n" + files[target] }
      : undefined,
    name: "staged-gradle-source-sets",
    queries: [
      ...base.queries.map(([line, name, file, n, token]) => [
        line,
        name,
        file,
        n + (drafts ? 1 : 0),
        token,
      ]),
      [4, "libraryPrivate", null],
    ],
  };
  const checks = {};
  fixture.prepare = async ({ root, home, env }) => {
    const input = {
      root,
      assets,
      cache: path.join(home, "visit"),
      env: process.env,
    };
    const get = (relativeSource) =>
      resolveKotlinSource({ ...input, relativeSource });
    const selected = await get(base.source),
      callerTest = await get(test);
    assert(
      selected.documentVisible(target) &&
        !selected.documentVisible(test) &&
        !selected.documentVisible(libTest) &&
        !selected.documentVisible(other),
    );
    assert(
      callerTest.documentVisible(test) &&
        callerTest.documentVisible(base.source) &&
        !callerTest.documentVisible(libTest) &&
        callerTest.key !== selected.key,
    );
    checks.mainTestVisibility = true;
    checks.usedInstalledWrapper = !process.env.GRADLE_HOME;
    const edited = path.join(root, convention);
    try {
      await writeFile(
        edited,
        "dependencies { implementation(project(':other')) }\n",
      );
      const changed = await get(base.source);
      assert(changed.key !== selected.key && changed.documentVisible(other));
      checks.conventionScriptInvalidated = true;
    } finally {
      await writeFile(edited, files[convention]);
    }
    const original = await get(base.source);
    assert(!original.documentVisible(other));
    fixture.sandboxProfile = original.sandboxProfile;
    Object.assign(env, original.environment);
  };
  try {
    const candidate = path.join(assets, "server/bin/kotlin-language-server");
    if (candidate !== (await realpath(candidate)))
      throw Error("Invalid sealed Kotlin executable");
    const result = await probe(fixture, assets, work, process.execPath, {
      kotlinExecutable: candidate,
    });
    for (const [p, t] of Object.entries(files))
      assert.equal(await readFile(path.join(work, fixture.name, p), "utf8"), t);
    checks.originalFilesUnchanged = true;
    return { checks, ...result };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const result = await verifyKotlinRuntime({
    assets: process.env.NAVIGATION_KOTLIN_ASSETS,
    probe: (await import("../qualify.mjs")).probe,
  });
  console.log(
    JSON.stringify(
      {
        stage: "local-qualification-only",
        arch: process.arch,
        packaged: false,
        ...result,
      },
      null,
      2,
    ),
  );
  if (!result.pass) process.exitCode = 1;
}
