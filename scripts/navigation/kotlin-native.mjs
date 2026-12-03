// Only the local evaluation overlay uses this transformation. Do not mutate project jars or JDKs.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  writeFile,
  readdir,
  mkdtemp,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { verifyNativeFiles } from "../terminal-native-build.mjs";
const code = (file, args, opts = {}) =>
  execFileSync(file, args, {
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
    ...opts,
  });
const listing = (f) =>
  code("/usr/bin/unzip", ["-Z1", f], { encoding: "utf8" })
    .trimEnd()
    .split("\n");
export const kotlinNatives = [
  "libjnidispatch.dylib",
  "libsqlitejdbc.dylib",
  "libjansi.dylib",
];
const isMacNative = (name) => /(?:\.jnilib|\.dylib)$/i.test(name);
const jvmProperties = {
  "jna.boot.library.path": "@",
  "jna.nosys": "true",
  "jna.noclasspath": "true",
  "jna.nounpack": "true",
  "org.sqlite.lib.path": "@",
  "org.sqlite.lib.name": "libsqlitejdbc.dylib",
  "library.jansi.path": "@",
  "library.jansi.name": "libjansi.dylib",
  "java.library.path": "@",
};
export async function stageKotlinNative(dir, arch) {
  const lib = path.join(dir, "server/lib"),
    native = path.join(dir, "native");
  await mkdir(native);
  const platform = arch === "arm64" ? "aarch64" : "x86_64";
  const components = {
    "kotlin-compiler-2.1.0.jar": {
      ["com/sun/jna/darwin-" +
      (arch === "arm64" ? "aarch64" : "x86-64") +
      "/libjnidispatch.jnilib"]: kotlinNatives[0],
      ["org/fusesource/jansi/internal/native/Mac/" +
      (arch === "arm64" ? "arm64" : "x86_64") +
      "/libjansi.jnilib"]: kotlinNatives[2],
    },
    "sqlite-jdbc-3.41.2.1.jar": {
      ["org/sqlite/native/Mac/" + platform + "/libsqlitejdbc.jnilib"]:
        kotlinNatives[1],
    },
    "jna-4.2.2.jar": {}, // main classpath's compatible JNA is provided earlier by kotlin-compiler
  };
  const record = [];
  for (const name of (await readdir(lib)).filter((n) => n.endsWith(".jar"))) {
    const file = path.join(lib, name),
      entries = listing(file),
      embedded = entries.filter(isMacNative);
    if (!embedded.length) continue;
    if (
      !components[name] ||
      entries.some((n) => /^META-INF\/[^/]+\.(?:SF|RSA|DSA|EC)$/i.test(n))
    )
      throw Error("Unexpected signed/unknown native container: " + name);
    const original = createHash("sha256")
      .update(await readFile(file))
      .digest("hex");
    for (const [member, output] of Object.entries(components[name])) {
      if (!embedded.includes(member))
        throw Error("Missing native member " + member);
      const target = path.join(native, output),
        bytes = code("/usr/bin/unzip", ["-p", file, member]);
      await writeFile(target, bytes, { mode: 0o755, flag: "wx" });
      const archs = code("/usr/bin/lipo", ["-archs", target], {
        encoding: "utf8",
      })
        .trim()
        .split(/\s+/);
      const nativeArch = arch === "arm64" ? "arm64" : "x86_64";
      if (!archs.includes(nativeArch))
        throw Error("Wrong embedded architecture " + output);
      if (archs.length > 1)
        code("/usr/bin/lipo", [target, "-thin", nativeArch, "-output", target]);
      code("/usr/bin/codesign", ["-f", "-s", "-", target]);
      await chmod(target, 0o755);
    }
    code("/usr/bin/zip", ["-q", "-d", file, ...embedded]);
    if (listing(file).some(isMacNative))
      throw Error("Unexpected remaining macOS native member: " + name);
    record.push({
      jar: name,
      originalSHA256: original,
      removed: embedded,
      extracted: components[name],
    });
  }
  await verifyNativeFiles(
    kotlinNatives.map((n) => path.join(native, n)),
    arch,
  );
  const launcher = path.join(dir, "server/bin/kotlin-language-server"),
    old = await readFile(launcher, "utf8");
  const anchor = '        -classpath "$CLASSPATH"';
  if (!old.includes(anchor)) throw Error("Upstream launcher changed");
  const flags = Object.entries(jvmProperties)
    .map(
      ([k, v]) =>
        '        "-D' +
        k +
        "=" +
        (v === "@" ? "$APP_HOME/../native" : v) +
        '" ' +
        String.fromCharCode(92),
    )
    .join("\n");
  await writeFile(launcher, old.replace(anchor, flags + "\n" + anchor));
  await writeFile(
    path.join(dir, "notices", "DARWIN-NATIVE-CHANGES.json"),
    JSON.stringify(record, null, 2) + "\n",
  );
}
export async function checkKotlinNative(dir, javaHome) {
  // JVM class-load logs report the exact file actually loaded. A successful JDK launch
  // alone would not catch extraction of a bundled JNI library to a writable temp dir.
  const work = await mkdtemp(path.join(tmpdir(), "goga-jni-proof-")),
    file = path.join(work, "NativeProbe.java"),
    log = path.join(work, "libraries.log");
  await writeFile(
    file,
    `import java.sql.*;class NativeProbe {public static void main(String[] args) throws Exception {System.out.println(Class.forName("com.sun.jna.Native").getField("POINTER_SIZE").get(null)); Class.forName("org.sqlite.JDBC");try(Connection c=DriverManager.getConnection("jdbc:sqlite::memory:")){c.createStatement().execute("select 1");} if(!org.fusesource.jansi.internal.JansiLoader.initialize())throw new Exception("Jansi not loaded");}}`,
  );
  const appLib = path.join(dir, "server/lib"),
    classpath = (await readdir(appLib))
      .filter((n) => n.endsWith(".jar"))
      .sort(
        (a, b) =>
          Number(b === "kotlin-compiler-2.1.0.jar") -
          Number(a === "kotlin-compiler-2.1.0.jar"),
      )
      .map((n) => path.join(appLib, n))
      .join(":");
  const native = path.join(dir, "native"),
    args = Object.entries(jvmProperties).map(
      ([k, v]) => "-D" + k + "=" + (v === "@" ? native : v),
    );
  code(
    path.join(javaHome, "bin/java"),
    [
      "-Xlog:library=info:file=" + log,
      ...args,
      "-Djava.io.tmpdir=" + work,
      "-cp",
      classpath,
      file,
    ],
    {
      cwd: work,
      env: { HOME: work, PATH: "/usr/bin:/bin", JAVA_HOME: javaHome },
    },
  );
  const output = await readFile(log, "utf8"),
    loaded = output
      .split("\n")
      .filter((l) =>
        /Loaded library .*lib(jni(dispatch)?|sqlitejdbc|jansi)\.(jnilib|dylib)/i.test(
          l,
        ),
      );
  if (
    !kotlinNatives.every((n) =>
      loaded.some((l) => l.includes(path.join(native, n))),
    ) ||
    loaded.some((l) => !l.includes(native + "/"))
  )
    throw Error("JVM loaded unexpected native libraries: " + loaded.join(";"));
  return {
    arch: process.arch,
    java: path.basename(javaHome),
    loaded: kotlinNatives.map((n) => "kotlin/native/" + n),
    macMembersRemaining: 0,
  };
}
