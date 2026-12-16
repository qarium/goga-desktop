# Native Processes structural preview

The bundle computes a **static, hook-free preview** for Goga 2.1.6. It renders the entire workflow using stock Goga/Jinja, uses its profile resolver, parser, compiler and stage ordering, and supplies in-memory input/output objects to the compiler. It does not start Docker, run pipeline stages, import project code or invoke a version probe in the project.

An assistant name on a stage is a reference, not a requirement to install a provider to view the diagram. Fully bound inputs use native compilation unchanged. For references with no declaration in the supplied sources, the worker validates the attachment's other rules, builds the graph without guessing the assistant's implementation, and returns the reference locations separately in `deferredAssistants`. The rendered workflow still contains the original attachments. A malformed workflow, an invalid attachment or a dependency error is not a deferred reference. The launch path does not use this preview.

Build (on macOS, native target architecture):

    npm run processes:stage
    npm run processes:qualify
    npm test -- tests/processes-engine.test.ts

Both normal and release packaging stage the component under Resources/processes-runtime (outside ASAR). Only builds need network access or the prefilled digest-keyed GOGA_PROCESSES_DOWNLOAD_CACHE. No installer or Python dependency is added to the user's global environment. Pins in stage.py cover the official Goga wheel, Jinja, PyYAML, MarkupSafe and CPython standalone distribution for each native architecture. It copies source modules without pip, setup.py, native PyYAML extensions or startup hooks. The runtime retains the packages' license notices.

The host identifies a compatible Python Goga launcher by reading its installation metadata, without executing it. It accepts the pinned release and explicitly verified compiler-equivalent builds only. Today `2.1.5.dev24+gc2dd9814e` has the same structural compiler as `2.1.6`: all 343 Python modules except the two CLI connection modules are byte-identical, and runtime dependency declarations match. A longer hash must match the full approved SHA to its entire supplied length. Other revisions, dirty suffixes and unknown wrappers have no verified structural preview; the source editors remain available.

To reproduce this finding, stage the runtime and run (Python 3.11+):

    python3 -I scripts/processes/verify-compiler-parity.py /path/to/goga c2dd9814e91dd25b2e74317448f966a3429fe788
    npm run processes:qualify

The first command compares the pinned wheel with immutable local Git objects, not an editable working tree. The second exercises the release and verified development version through the normal Desktop host with the same profile, macro, loop and workflow. For another revision, repeat the comparison with its full SHA, review any differences, qualify the candidate, and only then add its version and revision bound to the matching bundled engine. A matching minor version alone is not evidence of parity.

Native compile output distinguishes flow-level prompt, stage prompt and workflow-supplied stage description; the UI must not treat their concatenation as a verified effective instruction.

The packaged helper executes with isolated Python startup, an empty working directory context and a clean environment under a macOS deny-by-default process policy. It can read the trusted component itself and system loader files, not project paths, other home files or credential stores. It cannot fork, create project files or use the network. Only the chosen source buffers arrive on stdin. Work can be cancelled; no generated document is written back. CPU, duration and returned-data budgets apply to preview jobs, not to stored source or to any agent.

The qualification covers real macro/loop/conditional expansion and native field composition, selected profile origins, mode/phase distinctions, source-preserving draft compilation, and no-write/no-network/no-subprocess boundary probes on synthetic files. To test a packaged compiler directly, pass the absolute Resources/processes-runtime directory as the argument to npm run processes:qualify --. Application routing is checked separately by the Electron workspace smoke.


`npm run processes:schema-ui` checks real pointer and keyboard gestures in an isolated Electron renderer. `npm run processes:smoke -- "/absolute/path/to/Goga Desktop.app"` tests the signed application's preload/main/renderer with a disposable profile and project; it never opens a user's working copy. The macOS CI bundle runs both checks. Release verification exercises the shipped compiler and workspace from the mounted DMG on ARM64 and Intel, before copying either artifact.
