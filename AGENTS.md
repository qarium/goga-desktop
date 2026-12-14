# Working on Goga Desktop

Goga Desktop is a macOS Electron app for working with local projects, topic working copies, and Goga pipelines. Desktop manages the interface, host integration, and run state; Goga CLI defines and runs the pipelines, and Docker supplies their runtime. Change Desktop here, not the external Goga project. See the [README](README.md) for the user journey.

## Assistant architecture

- Use each agent's supported harness and its built-in tools as shipped. Let the harness own the agent loop, context management, questions, and tool calls. Desktop owns the UI, project/topic session routing, and how native approvals and tool activity are displayed.
- Do not add, wrap, or substitute model-facing tools for ordinary shell, file, search, or Git work. For Git conflicts, use the harness's Bash and file tools to inspect the real working tree and index, apply the requested fix, and verify it. Do not expose or extend `git_conflict` / `resolve_git_conflict` as alternatives. Desktop's existing **Finish merge** and **Abort merge** remain user actions; resolving conflicts does not rerun the original Desktop operation.
- The only permitted Desktop-owned assistant tool today is Desktop diagnostics, for state that belongs to the app and is not available to the harness. Add another only if the maintainer explicitly authorizes it for a Desktop-specific feature. Context badges and skills can guide the task; they do not grant permissions, replace tools, or change the tool set.

### Blocking product contract: native shell modes

- In an existing project or topic, a connection changes model transport and sign-in, not the user's ability to run a command. Use the harness's real tools. Do not use a command-name allowlist, a silent read grant, or an alternative Desktop tool to make a test pass.
- With approval, show the actual tool, arguments and (for Bash) working directory before execution. Each user approval is for one pending invocation only, with the ordinary user's permissions, never an approval for the session, a different command, or a later retry. Reject, Stop, or a stale decision must not start it. Do not transfer credentials to a model to achieve parity.
- Auto and With approval give the native workspace shell and its child processes the same ordinary user capabilities. Auto executes without asking; With approval requires one human decision about that invocation. Enforce this in the host, independent of flags supplied by the model, command names, network destinations or commands hidden in scripts/Makefiles. Plan and account credential protections remain separate. Do not grant the model process a reusable Docker socket or replay a partially completed command.
- If any selectable connection cannot satisfy this behavior, report the failing action and observed result to the maintainer. Do not invent a substitute, omit the case from release checks, or decide a product exception without their explicit agreement.
- Apply this contract to every selectable connection in the ordinary packaged app; Cursor is not a selectable connection. A new production restriction or missing connection requires an explicit product decision and is a release blocker until resolved. Keep Plan and Auto distinct. A successful `goga ... --info` run or `docker --version` is not evidence that a direct Docker command can communicate with a daemon.
- Require the CI approval matrix on the same built app with isolated fixtures: assert zero launches and zero returned data before a decision or after Reject, a single execution after Approve, actual output/exit status, and no replay. Include an unannotated `make check` that starts Docker as a child: verify zero launches after rejection, one after approval and one with no human decision in Auto. An unavailable tool, missing receipt, skipped connection or fallback to another harness is not a pass.

## Start a session

1. Run `git rev-parse --show-toplevel` and `git status --short --branch`. Verify that `origin` identifies `qarium/goga-desktop` without copying private paths or credentials into reports. The primary branch is `main`, tracking `origin/main`. Preserve unrelated edits. Do not create another checkout or worktree without explicit permission.
2. Find the affected screen or command, then follow its request to the code that owns the behavior. Look for an existing test of that path before changing it.
3. Choose the smallest isolated test that exercises the change. Opening the application, starting a pipeline, and running every test are **not** session initialization steps.

## Find the code

| If the task concerns… | Start here |
| --- | --- |
| Contextual assistant, conversations and actions | [Panel and sources](src/renderer/assistant), [host-owned sessions and scoped tools](src/host/assistant), [runtime qualification](guides/assistant-runtimes.md). Opening a source must not send; a draft is not a file write. |
| UI, project navigation, drafts | [React shell](src/renderer/App.tsx) and its feature components under [renderer](src/renderer/) |
| Windows, native panels, preload or IPC | [Electron entry](src/main/index.ts), [preload](src/main/preload.ts), [IPC handlers](src/main/ipc.ts) |
| Git, files, context ownership or launching Goga | [HostService](src/host/service.ts), then the corresponding [host module](src/host/) |
| Requests, responses and validation | [Bridge interface](src/shared/bridge.ts), [scope type](src/shared/context.ts), [shared schemas](src/shared/) |
| Terminal UI and native integration | [Terminal renderer](src/terminal/entry.ts), [terminal runtime](src/main/terminal-runtime.ts), [native helper](src/native/) |

To trace `readGitSummary`, start at the [renderer cache](src/renderer/git-summary-cache.ts). Its [read helper](src/renderer/read-request.ts) calls `window.goga.readRequest` through preload. The main process checks the sender and routes that request to the `read-git-summary` handler, which validates the scope before calling the host. The host resolves the working folder; an enabled UI control is not authorization.

## Keep contexts and user data separate

- A primary-project scope is explicit. Topic operations use the host-issued context for the project, year, topic and branch; its revision tracks freshness. Do not identify a copy by slug alone or fall back to the primary folder when a copy is unavailable. Keep drafts (including run kind), selections and late responses with their owner.
- Preserve host-side path, owner, revision and confirmation checks. For Git writes, recovery, sync or propagation, read the [Git and recovery contract](guides/git-and-recovery.md).
- Use disposable homes, projects, repositories, and fake executors for tests. Do not launch the user's Desktop, real Goga runs or Docker, or change their projects, settings or credentials without explicit authorization. Never bypass macOS safeguards.

## Verify a change

Use Node 24 (as in CI) and the lockfile. If dependencies are missing, run `npm ci` in this checkout. Match the check to the change:

| Check | Command |
| --- | --- |
| One relevant test (example) | `npm test -- tests/workspace-context.test.ts` |
| Full Vitest suite | `npm test` |
| TypeScript | `npm run typecheck` |
| Renderer, Electron bundles and native terminal components | `npm run build` (native macOS; does not open Desktop) |
| CI and release rules | `npm run test:release` (does not publish) |

Report what actually passed and what was not run. When adding, removing, or moving tests, follow the [CI guide](guides/ci.md). Before running a smoke script, check whether it launches an application, mounts a disk image, or writes outside a fixture.

## Publication boundaries

Keep the configured Git author. Do not add an AI assistant or model as a commit co-author, either when working on Desktop or in commits it creates for users. Preserve human co-authors supplied by the user.

Public documentation is in English; keep localized UI strings and their test fixtures intact. Use synthetic data, including in screenshots. Never commit personal paths, credentials, account details or actual user configurations. Do not publish build output or directories named `docs` (any case or depth). Do not publish, rewrite history, or perform destructive Git operations without separate permission. For user-facing text and language packs, follow the [localization guide](guides/localization.md). To update the README animation, follow the [tour recording guide](guides/readme-tour.md). For commits, tags or packaging, follow the [release guide](guides/releases.md).


### Background Bash lifecycle
After one approved native background launch, finishing a reply or leaving a project does not stop the command. The chat stays available. Tools follows the original job until a real exit or an explicit Stop; an acknowledged dispatch or a stop request is not an exit code. Goga stops live jobs on quit and never replays them after restart. A native runtime limitation that conflicts with this contract must be explicitly agreed; do not silently replace the tool or add a deadline.
