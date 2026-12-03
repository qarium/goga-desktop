# Go to definition in Overview

Open a source file in **Overview**. Put the caret on a name and press **F12**,
use the **Go to definition** button, or hold **Command** (Control on other
keyboards) and click it. One match opens directly; for several matches, choose
the file and line. **Back to previous location** restores the file and selection.
You do not need to open or save the destination first. An unsaved tab is used
as it appears in the editor; navigation does not save or commit it.

Project-wide navigation uses the language returned by `goga config language`
in the active working copy. It never searches a different topic to fill in a
missing definition. When the project service is unavailable, Overview identifies
the fallback to navigation within the current file.

## Candidate builds

Regular releases do not bundle language servers yet. They support navigation
within the current file. The instructions below are for opt-in test builds. The installer resources are shared: switching topics
does not install another copy of a language server. Opening a topic list does
not start indexing. Overview attaches one project or topic at a time and
retires its language server before attaching another. A server may use its
own helper processes.

- **JavaScript:** the candidate contains TypeScript Language Server and tsserver.
  Project configuration determines ESM re-exports and path aliases.
- **Python:** Pyright is included. First-party navigation does not require a
  system Python. A project environment is needed for installed libraries.
- **Go:** gopls is included; make the project Go toolchain and dependencies
  available locally. Neither a Go module nor a go.work file is generated for you.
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
