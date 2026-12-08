# Native navigation qualification

Standard macOS packaging stages **Python and Go** on the native builder. Desktop
does not install servers on the user's computer at first use. The package hook
rejects missing servers, a wrong architecture, and a stage sealed for another
profile. Release verification runs F12 in both languages from the mounted DMG.
The additional languages below are opt-in, not a five-language release claim.

Using Node 24 on the target architecture:

```sh
npm run navigation:stage  # standard: Python + Go
# Build an experimental local package (no release/publish).
GOGA_BUILD_NAVIGATION=1 npm run package -- --arm64  # use --x64 on an Intel Mac
# Exercise the four redistributable backends in the opt-in build.
NAVIGATION_APP="/absolute/path/to/Goga Desktop.app" npm run navigation:qualify -- golang javascript python swift
NAVIGATION_APP="/absolute/path/to/Goga Desktop.app" npm run navigation:qualify -- --drafts golang javascript python swift
```

Build separately on **native** macOS arm64 and x64. Only for the extended candidate, the selected builder Xcode must provide Swift 5.9.2 (15.2 was tested); no Apple compiler, SDK or toolchain framework is installed by the script or distributed with the app. Select the developer directory with `DEVELOPER_DIR` if needed. Staging uses the local Go 1.26.0 SDK or downloads the hashed official build toolchain into a disposable directory. Staging, not the application, contacts the upstream sources. The package hook verifies the target, entire staged tree and inputs before copying; the two executables are signed and verified in the final bundle.

## Candidate decisions

Measured payload bytes below are **logical file lengths** in the final arm64 resource tree, including notices, before final bundle signing. They are not installed-disk allocation, DMG bytes, process memory or cache size. The reported checks are raw LSP tests, not editor/UI tests. The fixture commands below regenerate their machine-readable results.

| Language | Artifact and project prerequisites | ARM offline fixtures | Intel native | Payload bytes |
|---|---|---|---|---:|
| Go | gopls v0.21.1; project Go on PATH, cached dependencies | Correct definition in module and go.work | Not run; build digest available | 28,147,543 |
| JavaScript | typescript-language-server 4.3.4, TypeScript 5.9.3, bundled Electron Node | ESM re-export + jsconfig alias, no system Node/npm or local TypeScript | Not run | 25,870,986 |
| Python | Pyright 1.1.408, bundled Electron Node; project interpreter/env only for its dependencies | Alias into unopened file; separate environment paths resolve different target lines. No system Python on PATH | Not run | 18,999,809 |
| Swift | SourceKit-LSP 5.9.2 from pinned sources; compatible installed Swift/SDK, prepared SwiftPM index | Same-target and cross-target definitions, no result without index | Not run | 61,639,148 |
| Kotlin | Patched fwcd 1.3.13, local qualification only; prepared Gradle/JVM project, project JDK | Correct overloaded alias, dirty-source navigation and exclusion of the inaccessible module. Unmodified backends failed control cases. | Not run | Not included in distributable build |

Swift uses an explicitly disclosed, digest-checked [source change](./swift-in-process.patch) to bind to the toolchain's own in-process analyzer instead of starting a separately owned Xcode XPC service. The same patch converts indexed Swift UTF-8 coordinates to a verified identifier token in the live LSP snapshot (using upstream SwiftSyntax). Shifts across an unchanged, unambiguous prefix/suffix are supported; a changed declaration line or ambiguous duplicate is rejected rather than guessed. Only source-built code is shipped; the installed Apple framework is loaded at runtime. The test explicitly builds the *disposable positive* SwiftPM fixture before launching the server. The negative fixture evaluates its manifest but does not build. Both preload manifest metadata with the normal SwiftPM protections enabled: macOS does not permit nesting the SwiftPM manifest sandbox inside the network-test sandbox. All actual definition requests and server children run with IP traffic blocked by the OS; local non-IP IPC is allowed. Paths in evidence are normalized only to remove the temporary root.

A second, developer-only Kotlin overlay is restricted to a local directory target: never CI, DMG, ZIP or a release. The build verifies the supplied fwcd binary and source archives, splits the current architecture's JNA, Jansi and SQLite JNI libraries out of the three unsigned input JARs, removes the other macOS native members, and pins the JVM to signed app-local dylibs. It performs a real class-load/SQLite query and checks the actual library paths. The detailed [38-component source and notice inventory](./kotlin-notice-inventory.md) documents why this is not yet a redistributable fifth backend. For this overlay, set GOGA_BUILD_NAVIGATION=1 and GOGA_LOCAL_KOTLIN_CANDIDATE=1, provide absolute NAVIGATION_KOTLIN_ARCHIVE, NAVIGATION_KOTLIN_SOURCE_ARCHIVE and JAVA_HOME, run node scripts/navigation/local-kotlin.mjs, then use electron-builder with a native directory target only.

The app does not expose the staging scripts, upstream download addresses or qualification controls to projects or the renderer. A positive source-level result on one Mac does not establish native Intel, a release signing/notarization claim, or the five-language release gate.


## Checking Kotlin without distributing the research artifact

See the [Kotlin candidate and distribution boundaries](kotlin/decision.md).
Only an explicitly opted-in local directory build can contain this overlay.
For a full backend qualification of that build, set an absolute fixture
`GRADLE_USER_HOME`, a prepared external project JDK (`JAVA_HOME`), and a
Gradle distribution/cached dependencies available offline (via the matching
cached wrapper or `GRADLE_HOME` and `GRADLE_RO_DEP_CACHE`). Then run both:

```sh
NAVIGATION_APP="/absolute/path/to/Goga Desktop.app" npm run navigation:qualify
NAVIGATION_APP="/absolute/path/to/Goga Desktop.app" npm run navigation:qualify -- --drafts
```

Both commands request **all five** languages, including a real Gradle
source-set fixture. They return failure if Kotlin is absent, unsealed, or
unable to start; the four-language filters above are only a partial check.
In packaged mode the script validates the complete bundle signature and Goga
bundle identifier, then uses only the app's Electron executable and server
assets, ignoring candidate/runtime location overrides. Without
`NAVIGATION_APP`, results are explicitly labeled as staged, not packaged.
The commands report base cases and hidden drafts separately.

Run the five-language GUI fixture on that app with the tested prepared project
JDK, Gradle and dependency-cache paths set in the test environment. The
packaged GUI test asserts the exact selected identifier on an unopened file,
then repeats F12 after inserting two unsaved lines in the hidden destination.
A passing local test is not a redistribution grant or a production release.
