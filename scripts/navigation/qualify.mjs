import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  stat,
  realpath,
} from "node:fs/promises";
import { once } from "node:events";
import { pathToFileURL, fileURLToPath } from "node:url";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from "vscode-jsonrpc/node.js";
import { fixtures } from "./fixtures.mjs";
import { stageRoot, treeDigest } from "./package.mjs";
import { qualificationApp } from "./qualification-app.mjs";
const project = fileURLToPath(new URL("../../", import.meta.url));
const { servers } = JSON.parse(
  await readFile(new URL("servers.lock.json", import.meta.url)),
);
const profile =
  "(version 1)(allow default)(deny network-outbound (remote ip))(deny network-inbound (local ip))";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
function deadline(p, ms) {
  let timer;
  return Promise.race([
    p,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("LSP timeout")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
export async function prepareSwiftManifest(exe, args, root, env) {
  const rootURI = pathToFileURL(root).href;
  // The source-built SwiftPM and the Xcode CLI have different manifest-cache keys,
  // even when they use the same SDK. Preload the manifest using the same engine:
  // no didOpen, definition, build or project dependencies are involved.
  const warm = spawn(exe, args, {
    cwd: root,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const peer = createMessageConnection(
    new StreamMessageReader(warm.stdout),
    new StreamMessageWriter(warm.stdin),
  );
  peer.listen();
  try {
    await deadline(
      peer.sendRequest("initialize", {
        processId: process.pid,
        rootUri: rootURI,
        capabilities: {},
        workspaceFolders: [{ uri: rootURI, name: path.basename(root) }],
      }),
      30000,
    );
    await peer.sendNotification("initialized", {});
    await deadline(peer.sendRequest("workspace/symbol", { query: "" }), 15000);
    await deadline(peer.sendRequest("shutdown", null), 5000);
    const exit = once(warm, "exit");
    await peer.sendNotification("exit");
    await deadline(exit, 4000);
  } finally {
    peer.dispose();
    if (warm.exitCode === null) warm.kill("SIGTERM");
  }
}

export async function probe(
  f,
  assets,
  work,
  nodeRuntime = process.env.NAVIGATION_NODE_RUNTIME || process.execPath,
  launch = {},
) {
  const root = path.join(work, f.name),
    home = path.join(work, "home-" + f.name),
    temp = path.join(home, "tmp");
  await mkdir(temp, { recursive: true });
  for (const [file, content] of Object.entries(f.files)) {
    const p = path.join(root, file);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, content);
  }
  const rootURI = pathToFileURL(root).href,
    source = pathToFileURL(path.join(root, f.source)).href,
    text = f.files[f.source],
    key = f.language;
  const env = {
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: temp,
    PATH: "/usr/bin:/bin",
    GOPATH: path.join(home, "go"),
    GOCACHE: path.join(home, "go-cache"),
    GOWORK: "auto",
    GOENV: "off",
    GOTOOLCHAIN: "local",
    GOTELEMETRY: "off",
    GOPROXY: "off",
    GOSUMDB: "off",
    SWIFTPM_MODULECACHE_OVERRIDE: path.join(home, "module-cache"),
    CLANG_MODULE_CACHE_PATH: path.join(home, "module-cache"),
    KTLSP_ANDROID_SOURCES_DOWNLOAD: "0",
    KTLSP_CACHE_DIR: path.join(home, "kt-cache"),
  };
  if (key === "golang") {
    const goRoot = execFileSync("go", ["env", "GOROOT"], {
      encoding: "utf8",
    }).trim();
    env.PATH = path.join(goRoot, "bin") + ":" + env.PATH;
  }
  if (key === "swift" && process.env.DEVELOPER_DIR)
    env.DEVELOPER_DIR = process.env.DEVELOPER_DIR;
  if (key === "kotlin" && process.env.JAVA_HOME)
    env.JAVA_HOME = process.env.JAVA_HOME;
  if (key === "swift") {
    // Warm the real SwiftPM manifest cache outside the network test, with its own
    // normal manifest sandbox active. macOS cannot nest two sandbox-exec calls.
    // The negative fixture only evaluates the local manifest; it does not build.
    const command = f.prepareSwift
      ? ["build", "--enable-index-store"]
      : ["package", "dump-package"];
    execFileSync("/usr/bin/xcrun", ["swift", ...command], {
      cwd: root,
      env,
      timeout: 120000,
    });
  }
  let exe = path.join(assets, servers[key].entry),
    args = [],
    init = {};
  if (key === "python" || key === "javascript") {
    // First-party Python and bundled tsserver must not depend on a system
    // Python/Node/npm executable, even on a developer machine.
    env.PATH = path.join(home, "empty-path");
    await mkdir(env.PATH, { recursive: true });
    args = [exe, "--stdio"];
    exe = nodeRuntime;
    env.ELECTRON_RUN_AS_NODE = "1";
    if (key === "javascript")
      init = {
        disableAutomaticTypingAcquisition: true,
        tsserver: {
          path: path.join(assets, "javascript/typescript/lib/tsserver.js"),
        },
      };
  }
  if (key === "kotlin")
    exe =
      launch.kotlinExecutable ?? process.env.NAVIGATION_KOTLIN_CANDIDATE ?? exe;
  if (f.prepare) await f.prepare({ root, home, env, args, init });
  if (key === "swift" && process.env.NAVIGATION_TRACE)
    args = ["--log-level", "debug"];
  await stat(exe);
  if (key === "python" || key === "javascript") await stat(args[0]);
  if (key === "swift") await prepareSwiftManifest(exe, args, root, env);
  const child = spawn(
    "/usr/bin/sandbox-exec",
    ["-p", f.sandboxProfile ?? profile, exe, ...args],
    {
      cwd: root,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  let stderr = "";
  child.stderr.on("data", (b) => {
    stderr = (stderr + b).slice(-1800);
    if (process.env.NAVIGATION_TRACE) process.stderr.write(b);
  });
  const conn = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  const closed = once(child, "exit").catch(() => {});
  conn.onRequest((method, p) =>
    method === "workspace/configuration"
      ? p.items.map(() => null)
      : method === "workspace/workspaceFolders"
        ? [{ uri: rootURI, name: f.name }]
        : null,
  );
  conn.listen();
  const got = [];
  try {
    const initialized = await deadline(
      conn.sendRequest("initialize", {
        processId: process.pid,
        rootUri: rootURI,
        workspaceFolders: [{ uri: rootURI, name: f.name }],
        capabilities: {
          general: { positionEncodings: ["utf-16"] },
          textDocument: { definition: { linkSupport: true } },
        },
        initializationOptions: init,
      }),
      60000,
    );
    if (
      initialized.capabilities.positionEncoding &&
      initialized.capabilities.positionEncoding !== "utf-16"
    )
      throw Error("Unexpected position encoding");
    await conn.sendNotification("initialized", {});
    await conn.sendNotification("textDocument/didOpen", {
      textDocument: {
        uri: source,
        version: 1,
        languageId: key === "golang" ? "go" : key,
        text,
      },
    });
    for (const [file, draft] of Object.entries(f.drafts ?? {})) {
      if (file === f.source || !Object.hasOwn(f.files, file))
        throw Error("Invalid fixture draft");
      await conn.sendNotification("textDocument/didOpen", {
        textDocument: {
          uri: pathToFileURL(path.join(root, file)).href,
          version: 1,
          languageId: key === "golang" ? "go" : key,
          text: draft,
        },
      });
    }
    for (const [line, word, target, targetLine, token] of f.queries) {
      const start = text.split("\n")[line].indexOf(word);
      if (start < 0) throw Error("Invalid fixture cursor");
      await f.beforeQuery?.({ conn, root, source, index: got.length });
      const expectedChar =
        target == null
          ? null
          : (f.drafts?.[target] ?? f.files[target])
              .split("\n")
              [targetLine].indexOf(token);
      const end = Date.now() + (target ? 20000 : 4000);
      let locations = [],
        correct = false;
      do {
        const result = await deadline(
          conn.sendRequest("textDocument/definition", {
            textDocument: { uri: source },
            position: { line, character: start + 1 },
          }),
          30000,
        );
        locations = (
          Array.isArray(result) ? result : result ? [result] : []
        ).map((l) => ({
          uri: l.targetUri ?? l.uri,
          range: l.targetSelectionRange ?? l.range,
        }));
        correct =
          target == null
            ? locations.length === 0
            : locations.length === 1 &&
              fileURLToPath(locations[0].uri) === path.join(root, target) &&
              locations[0].range.start.line === targetLine &&
              locations[0].range.start.character === expectedChar &&
              (key !== "swift" ||
                (locations[0].range.end.line === targetLine &&
                  locations[0].range.end.character ===
                    expectedChar + token.length));
        if (correct && target != null) break;
        await delay(400);
      } while (Date.now() < end);
      got.push({
        source: f.source,
        line,
        word,
        target,
        expected: { line: targetLine, character: expectedChar },
        locations: locations.map((l) => ({
          ...l,
          uri: l.uri.replace(rootURI, "file:///<fixture>"),
        })),
        pass: correct,
      });
    }
    for (const file of Object.keys(f.drafts ?? {}))
      if ((await readFile(path.join(root, file), "utf8")) !== f.files[file])
        throw Error("Unsaved draft was written to disk");
    return { pass: got.every((r) => r.pass), queries: got };
  } catch (e) {
    return {
      pass: false,
      error: String(e.message),
      stderr: stderr.replaceAll(root, "<fixture>").replaceAll(home, "<home>"),
      queries: got,
    };
  } finally {
    try {
      await deadline(conn.sendRequest("shutdown", null), 2000);
      await conn.sendNotification("exit");
    } catch {}
    conn.dispose();
    if (child.exitCode == null && child.signalCode == null) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    }
    await Promise.race([closed, delay(1000)]);
    if (child.exitCode == null && child.signalCode == null) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    }
  }
}
export async function qualify() {
  if (process.platform !== "darwin")
    throw Error("Native macOS qualification required");
  const app = process.env.NAVIGATION_APP;
  let assets =
      process.env.NAVIGATION_ASSET_ROOT || stageRoot(project, process.arch),
    nodeRuntime = process.env.NAVIGATION_NODE_RUNTIME || process.execPath;
  if (app) ({ assets, nodeRuntime } = await qualificationApp(app));
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-nav-qualify-")),
  );
  try {
    const rows = [];
    const options = process.argv.slice(2),
      filter = options.filter((s) => s !== "--drafts");
    const cases = options.includes("--drafts")
      ? fixtures
          .filter((f) =>
            [
              "esm-reexport-alias",
              "alias-unopened",
              "go-module",
              "swiftpm-prepared-index",
            ].includes(f.name),
          )
          .map((f) => {
            const drafts = {};
            const queries = f.queries.map(
              ([line, word, target, destLine, token]) => {
                drafts[target] = "\n\n" + f.files[target];
                return [line, word, target, destLine + 2, token];
              },
            );
            return { ...f, name: f.name + "-hidden-draft", queries, drafts };
          })
      : fixtures;
    if (options.includes("--drafts")) {
      const src = fixtures.find((f) => f.name === "swiftpm-prepared-index"),
        target = "Sources/Lib/Export.swift";
      const unicodeFiles = {
        ...src.files,
        [target]: "/* 🚀 Кириллица */ public func deliver() {}\n",
      };
      cases.push({
        ...src,
        name: "swiftpm-unicode",
        files: unicodeFiles,
        queries: [[1, "deliver", target, 0, "deliver"]],
      });
      cases.push({
        ...src,
        name: "swiftpm-renamed-draft",
        drafts: { [target]: "public func renamed() {}\n" },
        queries: [[1, "deliver", null]],
      });
      cases.push({
        ...src,
        name: "swiftpm-ambiguous-draft",
        drafts: { [target]: src.files[target] + src.files[target] },
        queries: [[1, "deliver", null]],
      });
    }
    // Stock and draft modes each explicitly include Kotlin. No automatic fallback
    // to an arbitrary server, PATH, candidate override or the other working tree.
    if (options.includes("--drafts"))
      cases.push(fixtures.find((f) => f.language === "kotlin"));
    for (const f of cases.filter(
      (f) => !filter.length || filter.includes(f.language),
    )) {
      console.error("Checking " + f.name);
      const check = async () => {
        if (f.language !== "kotlin") return probe(f, assets, work, nodeRuntime);
        let location;
        if (app) {
          location = path.join(assets, "kotlin");
          if (location !== (await realpath(location)))
            throw Error("Invalid packaged Kotlin resources");
          for (const name of [
            "LOCAL-QUALIFICATION-ONLY.txt",
            "model.init.gradle",
            "server/lib/goga-navigation-source-roots.jar",
            "notices/JVM-NATIVE-PROOF.json",
          ]) {
            const file = path.join(location, name);
            if (file !== (await realpath(file)) || !(await stat(file)).isFile())
              throw Error("Missing sealed Kotlin resource: " + name);
          }
        } else {
          // The non-distributable Kotlin overlay is stored independently of the
          // four-server dev tree. Verify its complete staged bytes before use.
          const normal = stageRoot(project, process.arch);
          if ((await realpath(assets)) !== (await realpath(normal)))
            throw Error(
              "Nonstandard asset root has no verified sibling Kotlin stage",
            );
          location = path.join(
            path.dirname(normal),
            ".local-only-kotlin",
            process.arch,
          );
          const record = JSON.parse(await readFile(location + ".json", "utf8"));
          if (
            record.arch !== process.arch ||
            record.scope !== "local-only" ||
            record.sha256 !== (await treeDigest(location))
          )
            throw Error("Kotlin stage failed integrity verification");
        }
        const { verifyKotlinRuntime } =
          await import("./kotlin/verify-runtime.mjs");
        return verifyKotlinRuntime({
          assets: location,
          probe,
          drafts: options.includes("--drafts"),
        });
      };
      const evidence = await check().catch((e) => ({
        pass: false,
        error: e.message.replaceAll(work, "<fixture>"),
      }));
      rows.push({
        language: f.language,
        fixture:
          f.language === "kotlin"
            ? "gradle-visible-source-sets" +
              (options.includes("--drafts") ? "-hidden-draft" : "")
            : f.name,
        ...evidence,
      });
    }
    const result = {
      arch: process.arch,
      platform: process.platform,
      network:
        "IP connections denied for LSP and descendants; local OS IPC allowed",
      packaged: Boolean(app),
      signatureVerified: Boolean(app),
      runtime: path.basename(nodeRuntime),
      rows,
    };
    console.log(JSON.stringify(result, null, 2));
    if (rows.some((r) => !r.pass) || !rows.length) process.exitCode = 1;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  await qualify();
