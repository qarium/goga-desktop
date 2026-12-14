// All fixtures are materialized under a disposable temp root. Nothing is written to a user project.
const goMain =
  'package main\nimport "example.test/app/lib"\nfunc main(){ lib.Deliver(); _ = lib.Parcel{} }\n';
const goLib = "package lib\n\nfunc Deliver() {}\n\ntype Parcel struct { ID string }\n";
const goQueries = [
  [1, "example.test/app/lib", "lib/exports.go", 0, "package lib"],
  [2, "Parcel", "lib/exports.go", 4, "Parcel"],
  [2, "Deliver", "lib/exports.go", 2, "Deliver"],
];
const ktLib =
  "package shared\nfun deliver(value: String) = value\nfun deliver(value: Int) = value + 1\n";
const swiftPackage =
  '// swift-tools-version: 5.9\nimport PackageDescription\nlet package = Package(name:"Probe",targets:[.target(name:"Lib"),.target(name:"Caller",dependencies:["Lib"])])\n';
const swiftFiles = {
  "Package.swift": swiftPackage,
  "Sources/Lib/Export.swift": "public func deliver() {}\n",
  "Sources/Caller/Helper.swift": "func localAction() {}\n",
  "Sources/Caller/Use.swift":
    "import Lib\nfunc run() { localAction(); deliver() }\n",
};
export const fixtures = [
  {
    name: "esm-reexport-alias",
    language: "javascript",
    source: "src/use.js",
    files: {
      "jsconfig.json": JSON.stringify({
        compilerOptions: {
          checkJs: true,
          baseUrl: ".",
          paths: { "@lib/*": ["lib/*"] },
        },
      }),
      "src/use.js":
        "import { deliver } from '@lib/barrel';\n/* 🚀 */ deliver();\n",
      "lib/barrel.js": "export { deliver } from './origin.js';\n",
      "lib/origin.js": "export function deliver() {}\n",
    },
    queries: [[1, "deliver", "lib/origin.js", 0, "deliver"]],
  },
  {
    name: "alias-unopened",
    language: "python",
    source: "use.py",
    files: {
      "use.py": "from module import deliver as aliased\naliased()\n",
      "module.py": "def deliver():\n    pass\n",
    },
    queries: [[1, "aliased", "module.py", 0, "deliver"]],
  },
  ...["project", "topic"].map((owner, i) => {
    const target =
      ".venvs/" + owner + "/lib/python3.11/site-packages/package_a/__init__.py";
    return {
      name: "environment-" + owner,
      language: "python",
      source: "use.py",
      files: {
        "use.py": "from package_a import selected as aliased\naliased()\n",
        "pyrightconfig.json": JSON.stringify({
          venvPath: ".venvs",
          venv: owner,
          pythonVersion: "3.11",
        }),
        [target]: "\n".repeat(i + 1) + "def selected(): pass\n",
      },
      queries: [[1, "aliased", target, i + 1, "selected"]],
    };
  }),
  {
    name: "go-module",
    language: "golang",
    source: "main.go",
    files: {
      "go.mod": "module example.test/app\ngo 1.23\n",
      "main.go": goMain,
      "lib/exports.go": goLib,
    },
    queries: goQueries,
  },
  {
    name: "go-work",
    language: "golang",
    source: "caller/main.go",
    files: {
      "go.work": "go 1.23\nuse (\n ./caller\n ./lib\n)\n",
      "caller/go.mod": "module example.test/app\ngo 1.23\n",
      "caller/main.go": goMain,
      "lib/go.mod": "module example.test/app/lib\ngo 1.23\n",
      "lib/exports.go": goLib,
    },
    queries: goQueries,
  },
  {
    name: "gradle-overloaded-alias",
    language: "kotlin",
    source: "app/src/main/kotlin/Use.kt",
    files: {
      "settings.gradle.kts":
        'pluginManagement { repositories { gradlePluginPortal(); mavenCentral() } }\nrootProject.name="fixture"\ninclude(":app",":lib")\n',
      "build.gradle.kts":
        'plugins { kotlin("jvm") version "2.1.0" apply false }\nallprojects { repositories { mavenCentral() } }\n',
      "app/build.gradle.kts":
        'plugins { kotlin("jvm") }\ndependencies { implementation(project(":lib")) }\n',
      "lib/build.gradle.kts": 'plugins { kotlin("jvm") }\n',
      "app/src/main/kotlin/Use.kt":
        'package caller\nimport shared.deliver as invokeIt\nfun a() = invokeIt("x")\nfun b() = invokeIt(7)\n',
      "lib/src/main/kotlin/Export.kt": ktLib,
    },
    queries: [
      [2, "invokeIt", "lib/src/main/kotlin/Export.kt", 1, "deliver"],
      [3, "invokeIt", "lib/src/main/kotlin/Export.kt", 2, "deliver"],
    ],
  },
  {
    name: "swiftpm-prepared-index",
    language: "swift",
    source: "Sources/Caller/Use.swift",
    prepareSwift: true,
    files: swiftFiles,
    queries: [
      [1, "localAction", "Sources/Caller/Helper.swift", 0, "localAction"],
      [1, "deliver", "Sources/Lib/Export.swift", 0, "deliver"],
    ],
  },
  {
    name: "swiftpm-no-index",
    language: "swift",
    source: "Sources/Caller/Use.swift",
    files: swiftFiles,
    queries: [[1, "deliver", null]],
  },
];
