# Go to definition in Project

Open a source file in the **Project** tab. Put the caret on a name and press **F12**,
use the **Go to definition** button, or hold **Command** (Control on other
keyboards) and click it. One match opens directly; for several matches, choose
the file and line. **Back to previous location** restores the file and selection.
You do not need to open or save the destination first. An unsaved tab is used
as it appears in the editor; navigation does not save or commit it.

Hold Command with the pointer over an identifier or a Go import path: a
resolvable target is underlined and the cursor becomes a pointer. Releasing
Command removes the underline. Hovering does not open a file or add a history entry.

Project-wide navigation uses the language returned by `goga config language`
in the active working copy. It never searches a different topic to fill in a
missing definition. If the language server points to a definition outside the
working copy (for example, the Go standard library), Desktop explains the
boundary without opening that file. When the project service is unavailable, the editor identifies
the fallback to navigation within the current file.

## Python and Go in the standard installer

In v0.0.16 the installer omitted the language servers, so only definitions in
the open file worked. The corrected installer includes these two servers; there
is nothing extra to download at first use.

- **Python:** Pyright runs with Goga. Jumping between the project's own modules
  does not require a system Python. Configure the project environment to resolve
  packages installed in a virtual environment.
- **Go:** gopls is bundled; the Go SDK is not. The configured Goga language is
  `golang`. In a Go module you can jump from a local import path to the
  imported package declaration, or from a struct name to its declaration in
  another file or package. The destination must be inside the active project
  or topic. Dependencies must already be available locally.

  If navigation works from Terminal but not from Finder, set the project's
  `GOROOT` to the absolute SDK directory reported by `go env GOROOT` (not to
  its `bin` directory). Desktop then uses that SDK's `bin/go`, even if the GUI
  cannot find Go on `PATH`. Without `GOROOT`, the project needs `go` on its
  `PATH`. No Go toolchain or module download is started.

  Normally Go discovers the existing `go.mod` or `go.work`; Desktop does not
  generate one. For a custom multi-module workspace, set the project environment
  variable `GOWORK` to the absolute path of an existing workspace file inside
  the active working copy. A symlink to another copy is not accepted.
  `GOWORK=off` disables workspace mode; `auto` restores Go's normal discovery.

All topics share the installed binaries. Opening a topic list does not start
indexing; Desktop attaches to one project or topic at a time and retires the
previous server when it switches.

## Additional languages in candidate builds

- **JavaScript:** the extended candidate contains TypeScript Language Server and
  tsserver. Project configuration determines ESM re-exports and path aliases.
- **Swift:** this candidate uses SourceKit-LSP built from Swift 5.9.2 sources.
  The compatible project toolchain and macOS SDK are separate prerequisites.
  SwiftPM navigation between targets uses the project's existing index. Build
  the project normally if its index is missing; F12 does not run a build.
- **Kotlin:** the local candidate targets prepared Gradle/JVM projects. It uses
  the active file’s Gradle source set and its compilation dependencies to select
  the correct overload; it does not treat all Kotlin files as a single module.
  Project JDK, Gradle and dependencies must be available offline. F12 evaluates
  Gradle project configuration, but does not request compilation. A previously
  installed Gradle wrapper distribution can be reused without running the
  wrapper. If discovery fails, set the project’s JAVA_HOME or GRADLE_HOME. Only use this
  with a project whose build logic you trust. Android and multiplatform builds
  have not been qualified. The JVM backend is not yet in general releases.

## Checking a signed candidate

Use Node 24 on the native target architecture. With the project dependencies
installed and the matching Swift toolchain selected:

```sh
GOGA_BUILD_NAVIGATION=1 npm run package
NAVIGATION_APP="/absolute/path/to/Goga Desktop.app" npm run navigation:qualify -- golang javascript python swift
node scripts/overview-navigation-packaged.mjs "/absolute/path/to/Goga Desktop.app"
```

The explicit list checks the four backends available in this opt-in build.
Without a language list the command requires all five, including the local-only
Kotlin overlay. It runs real bundled language servers and asserts source ranges on
disposable fixtures. The second launches the signed GUI with a separate profile,
presses F12, goes back, and checks that source files on disk did not change.
Passing one language or one architecture is not qualification of the full set.
