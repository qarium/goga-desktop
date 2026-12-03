// Qualification only: never run a project build or resolve a user's classpath on editor open.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { fixtures } from "../fixtures.mjs";
import { buildRootsCandidate } from "./build-roots-candidate.mjs";
import { probe } from "../qualify.mjs";

const sha256 =
  "4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2";
const base = fixtures.find((f) => f.name === "gradle-overloaded-alias");
const distinct = "other/src/main/kotlin/Other.kt";
const gradleProfile =
  '(version 1)(allow default)(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))';
function input(name) {
  const p = process.env[name];
  if (!p || !path.isAbsolute(p)) throw Error("Supply an absolute " + name);
  return p;
}

// Gradle's API determines the resolved project edges, not a parser for build.gradle.
// The LSP receives those precomputed jar paths through fwcd's documented resolver.
// Gradle's daemon/lock protocol requires machine-local IPC for preparation only;
// the actual language server still runs with the stricter deny-network-all profile.
async function prepare({ root, home, env, args, init }, external, patched) {
  const gradle = input("NAVIGATION_KOTLIN_GRADLE"),
    seed = input("NAVIGATION_KOTLIN_GRADLE_CACHE");
  const gradleHome = path.join(home, "gradle"),
    model = path.join(home, "model.json");
  await mkdir(gradleHome, { recursive: true });
  const initFile = path.join(home, "export.gradle");
  await writeFile(
    initFile,
    `allprojects {
    ${external ? 'apply plugin: "idea"' : ""}
    if (path == ':app') tasks.register('qualificationModel') {
      doLast {
        def conf = project.configurations.compileClasspath
        def edges = conf.incoming.resolutionResult.allComponents.findAll {
          it.id instanceof org.gradle.api.artifacts.component.ProjectComponentIdentifier
        }.collect { it.id.projectPath }
        new File(System.getenv('MODEL_OUTPUT')).text = groovy.json.JsonOutput.toJson([
          projects: edges.sort(), classpath: conf.files.collect { it.absolutePath }.sort(),
          sourceRoots: edges.collectMany { p -> rootProject.project(p).sourceSets.main.allSource.srcDirs.findAll { it.isDirectory() }.collect { it.canonicalPath } }.unique().sort()])
      }
    }
  }`,
  );
  const jdk = await realpath(input("JAVA_HOME"));
  const javaRelease = await readFile(path.join(jdk, "release"), "utf8");
  if (!(Number(/JAVA_VERSION="(\d+)/.exec(javaRelease)?.[1]) >= 17))
    throw Error("The fixture needs JDK 17+");
  const prepEnv = {
    ...env,
    JAVA_HOME: jdk,
    GRADLE_USER_HOME: gradleHome,
    GRADLE_RO_DEP_CACHE: seed,
    GRADLE_OPTS: '-Djava.net.preferIPv4Stack=true -Duser.home="' + home + '"',
    MODEL_OUTPUT: model,
  };
  try {
    execFileSync(
      "/usr/bin/sandbox-exec",
      [
        "-p",
        gradleProfile,
        gradle,
        "--offline",
        "--no-daemon",
        "--max-workers=2",
        "--console=plain",
        "--project-cache-dir",
        path.join(home, "project-cache"),
        "-I",
        initFile,
        ":app:qualificationModel",
        ...(external ? ["idea"] : []),
      ],
      {
        cwd: root,
        env: prepEnv,
        timeout: 150_000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (e) {
    throw Error(
      "Gradle offline model preparation failed: " +
        String(e.stderr || e.message).slice(-2400),
    );
  }
  const { projects, classpath, sourceRoots } = JSON.parse(
    await readFile(model, "utf8"),
  );
  assert.deepEqual(
    projects,
    [":app", ":lib"],
    "The unrelated module must not enter the app's resolved classpath",
  );
  assert.ok(
    classpath.some((p) => /kotlin-stdlib[^/]*\.jar$/.test(p)),
    "Resolved Kotlin runtime missing",
  );
  if (external) {
    // Gradle's own IDEA plugin exports its resolved module model in preparation.
    // Runtime import reads it from the single workspace root without starting Gradle.
    const idea = path.join(root, ".idea");
    await mkdir(idea, { recursive: true });
    for (const [name, component] of [
      ["modules", "ProjectModuleManager"],
      ["misc", "ProjectRootManager"],
    ]) {
      const fragment = execFileSync(
        "/usr/bin/xmllint",
        [
          "--xpath",
          '/project/component[@name="' + component + '"]',
          path.join(root, "fixture.ipr"),
        ],
        { encoding: "utf8" },
      );
      await writeFile(
        path.join(idea, name + ".xml"),
        '<project version="4">' + fragment + "</project>\n",
      );
    }
    env.JAVA_HOME = jdk;
    env.GRADLE_USER_HOME = gradleHome;
    env.GRADLE_RO_DEP_CACHE = seed;
    env.JAVA_TOOL_OPTIONS =
      '-Duser.home="' + home + '" -Djava.awt.headless=true';
    args.push(
      "--stdio",
      "--data-sharing=none",
      "--system-path=" + path.join(home, "server"),
    );
    Object.assign(init, {
      defaultSdk: jdk,
      projects: [
        {
          type: "jps",
          path: pathToFileURL(root).href,
          offline: true,
          downloadAdditionalArtifacts: false,
        },
      ],
    });
    return;
  }
  if (patched) {
    const allowed = path.join(home, "visible-source-sets");
    assert.ok(
      sourceRoots.length &&
        sourceRoots.every((p) => p.startsWith(root + path.sep)),
      "Invalid test source roots",
    );
    await writeFile(allowed, sourceRoots.join("\n") + "\n");
    env.GOGA_KOTLIN_SOURCE_ROOTS_FILE = allowed;
  }
  const config = path.join(home, "configuration");
  await mkdir(path.join(config, "kotlin-language-server"), { recursive: true });
  await writeFile(
    path.join(config, "kotlin-language-server", "classpath.txt"),
    classpath.join(path.delimiter),
  );
  await writeFile(
    path.join(config, "kotlin-language-server", "classpath"),
    '#!/bin/sh\nexec /bin/cat "$XDG_CONFIG_HOME/kotlin-language-server/classpath.txt"\n',
    { mode: 0o755 },
  );
  env.XDG_CONFIG_HOME = config;
  env.JAVA_HOME = jdk;
  env.JAVA_OPTS = '-Duser.home="' + home + '"';
}

export async function qualifyKotlin() {
  if (process.platform !== "darwin")
    throw Error("The offline profile requires native macOS");
  const external = process.argv.includes("--external-jetbrains");
  const patched = !external && process.argv.includes("--source-roots");
  const externalBin = external && input("NAVIGATION_KOTLIN_EXTERNAL");
  const zip = !external && input("NAVIGATION_KOTLIN_ARCHIVE");
  if (zip) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(zip)) hash.update(chunk);
    assert.equal(
      hash.digest("hex"),
      sha256,
      "Not the approved 1.3.13 qualification input",
    );
  } else {
    const info = JSON.parse(
      await readFile(
        path.join(path.dirname(externalBin), "../product-info.json"),
        "utf8",
      ),
    );
    assert.equal(info.productCode, "ILS");
    assert.equal(info.buildNumber, "271.3588.0");
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", externalBin]);
  }
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-kotlin-qualification-")),
  );
  const previous = process.env.NAVIGATION_KOTLIN_CANDIDATE;
  try {
    if (zip) execFileSync("/usr/bin/unzip", ["-q", zip, "-d", work]);
    if (patched)
      await buildRootsCandidate(
        path.join(work, "server"),
        work,
        input("JAVA_HOME"),
        input("NAVIGATION_KOTLIN_SOURCE_ARCHIVE"),
      );
    process.env.NAVIGATION_KOTLIN_CANDIDATE =
      externalBin || path.join(work, "server/bin/kotlin-language-server");
    const files = {
      ...base.files,
      "settings.gradle.kts":
        base.files["settings.gradle.kts"] + 'include(":other")\n',
      "other/build.gradle.kts": base.files["lib/build.gradle.kts"],
      [distinct]: "package separate\nfun deliver(value: Boolean) = !value\n",
    };
    const fixture = {
      ...base,
      files,
      prepare: (ctx) => prepare(ctx, external, patched),
      name: "prepared-gradle-model",
    };
    const invisible = {
      ...fixture,
      name: "unrelated-gradle-module",
      files: {
        ...files,
        [base.source]:
          "package caller\nimport separate.deliver as invokeIt\nfun invalidCall() = invokeIt(true)\n",
      },
      queries: [[2, "invokeIt", null]],
    };
    const target = base.queries[0][2];
    const collision = {
      ...fixture,
      name: "unrelated-same-signature",
      files: {
        ...files,
        [distinct]:
          "package shared\nfun deliver(value: String) = value.uppercase()\n",
      },
    };
    const dirty = {
      ...fixture,
      name: "hidden-target-draft",
      drafts: { [target]: "// 🐈 draft, not on disk\n" + files[target] },
      queries: base.queries.map(([line, name, file, n, token]) => [
        line,
        name,
        file,
        n + 1,
        token,
      ]),
    };
    const cases = [fixture, invisible, collision, dirty];
    const rows = [];
    for (const f of cases) {
      const r = await probe(f, work, work).catch((e) => ({
        pass: false,
        error: String(e.message).replaceAll(work, "<fixture>"),
      }));
      const originalFilesUnchanged = (
        await Promise.all(
          Object.entries(f.files).map(
            async ([p, t]) =>
              (await readFile(path.join(work, f.name, p), "utf8")) === t,
          ),
        )
      ).every(Boolean);
      const model = await readFile(
        path.join(work, "home-" + f.name, "model.json"),
        "utf8",
      )
        .then(JSON.parse)
        .catch(() => null);
      rows.push({
        name: f.name,
        ...r,
        pass: r.pass && originalFilesUnchanged,
        resolvedAppProjects: model?.projects ?? null,
        originalFilesUnchanged,
      });
    }
    const result = {
      candidate: external
        ? "externally installed JetBrains 271.3588.0"
        : "fwcd/kotlin-language-server@1.3.13",
      ...(external ? {} : { archiveSha256: sha256 }),
      sourceRootsPatch: patched,
      arch: process.arch,
      packaged: false,
      gradleNetwork: "Gradle --offline; outbound restricted to loopback",
      lspNetwork: "deny network*",
      rows,
    };
    console.log(JSON.stringify(result, null, 2));
    if (!rows.every((r) => r.pass)) process.exitCode = 1;
  } finally {
    if (previous === undefined) delete process.env.NAVIGATION_KOTLIN_CANDIDATE;
    else process.env.NAVIGATION_KOTLIN_CANDIDATE = previous;
    if (process.env.NAVIGATION_KEEP_FIXTURE)
      console.error("Disposable fixture retained:", work);
    else await rm(work, { recursive: true, force: true });
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  await qualifyKotlin();
