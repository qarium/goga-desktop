# Assistant runtimes and model connections

An assistant connection is not a terminal command. Desktop starts the harness assigned to the connection, not a command from the user's PATH. Choosing an agent or opening an assistant entry point does not download or launch a runtime. The connection check in Settings checks runtime availability without sending a chat message.

When the assistant needs a decision, Desktop shows the harness’s question directly, including in **With approval**. Selecting a choice, typing an answer or skipping the question is not permission to run a command or change a file. If the next action needs approval, it gets its own **Approve / Reject** card.

## Local skill folders

In **Settings → Assistant → Skills**, add a folder and give it a name. Choose a folder containing skill directories with a regular `SKILL.md`, or choose a single skill directory. Desktop stores the location; it does not install a Git client, clone a repository, or update the checkout. Register trusted folders only: the model can receive their instructions when it uses a skill.

All registered folders are enabled by default for project and topic chats. Edit a connection to exclude a whole folder or individual skills. When a chat starts, Desktop remembers the available names, **not the instructions**. Adding a new skill or changing the checkboxes affects new chats. Reopening the same chat does not silently change its list. Each approved use (or use in Auto) reads the current `SKILL.md`. An ordinary `git pull` is enough: no restart, re-registration or new chat is needed to pick up edits to an existing skill. Already delivered tool results remain part of the chat history; Desktop never replays them.

Type `/` at the start of a message to see enabled skills from your folders. If none are available in this chat, no suggestions appear. Bundled Desktop skills stay available to the assistant but are not listed. The arrow keys move through suggestions; a click, Tab or Enter inserts the command without sending. Escape closes the suggestions. You can also type a command yourself, including a bundled skill’s name (for example, `/goga-demonstration Show the diagram`). Add a task after the name or send just the command. For local skills use the directory name; spaces in a name become hyphens. If two enabled skills have the same name, Desktop can distinguish them by folder, for example `/team:review`. An explicit request is not approval to read an external file or perform the task's actions. The original command remains in chat history.

Removing a folder disconnects it from every connection and prevents further reads without deleting the source. A missing file fails that read rather than returning a stale copy. Application diagnostics stays separate and does not get file access. Importing instructions does not execute repository hooks or grant new tools or permissions.

## Supported configurations

- **Qwen Code (Apple Silicon):** the Qwen connection uses the same bundled direct OpenCode SDK as linked ChatGPT, with an OpenAI-compatible Chat Completions backend. It does not launch Qwen CLI or expose its legacy Desktop tool catalog.
- **Codex (ACP 2.1.1, runner 0.159.3)** and **OpenCode (1.18.34):** pinned npm distributions on Apple Silicon macOS. Packaging installs them using separate checked-in lockfiles before collecting resources. For a development checkout run `npm run assistant:stage`. The application never downloads them at runtime.
- **Claude Code (ACP 0.109.1, SDK 0.3.330):** public Desktop builds do not contain Claude Code. On Apple Silicon, install the pinned standalone release directly from Claude Code settings. No global executable or existing Claude profile is used.
- **Cursor:** a reserved connection type, not a bundled or authenticated transport. No fallback to an installed Cursor command.
- Secondary runtimes are not qualified for Intel macOS. An unavailable package or architecture fails closed.

The end-to-end verified configuration for these drivers is a trusted loopback model endpoint (HTTP on localhost with an explicit nonprivileged port, ending in `/v1`). Qwen and OpenCode use the OpenAI chat format, Codex needs Responses with namespaced tool-call support, and Claude needs the Anthropic Messages endpoint at the same origin. A successful protocol check is not proof that every model supports tools or that an online subscription works. Desktop does not discover or reuse logins, Keychain entries, CLI configuration or API keys from the shell.

The following describes the broker-backed adapters, not the direct OpenCode workspace route or native Claude Code account and Custom server routes described below. In a project or topic, Desktop starts the adapter in the actual working directory of that context. General conversations use a private scratch directory. Each turn still gets a private HOME and scratch space. The adapter may include this directory path in its model context. The adapter can inspect the working directory itself (including its immediate entry names), but the grant does not allow direct reading or writing of project file contents. When the user sends a question in a project or topic, the agent can use the Desktop broker to read eligible files and local Git state in that workspace without a copy. The broker does not provide general shell access, and operations with side effects require a separate confirmation. Runtime access to files, executables and network destinations remains restricted; only the chosen loopback model, scoped Desktop tool endpoint and (for OpenCode) its own authenticated loopback listener may be reachable.

## One OpenCode harness, two model connections (Apple Silicon)

The project/topic chat, working directory, tool catalog, approvals, shell execution, activity receipts and stop/resume behavior belong to OpenCode. Choosing a different model backend must not select a second agent loop, a differently restricted Bash or a replacement MCP catalog. Connections keep separate chat and authorization identities; selecting Qwen never sends a ChatGPT conversation or token to the Qwen endpoint.

| Connection | Model transport and authentication |
| --- | --- |
| Codex with ChatGPT | The selected ChatGPT account, model and Responses transport. |
| Qwen Code | The saved connection’s model, permitted endpoint and optional API key (Chat Completions). No ChatGPT account is needed. |

Cursor is a reserved choice in Settings. It has no configured model endpoint, authorization or executable route in Desktop. It must not silently fall back to another provider. A future Cursor **model backend** for this group must use the same OpenCode harness and pass the same packaged checks; an API that runs a separate remote agent is not equivalent.

### Codex with a linked ChatGPT account

In the public Apple Silicon build starting with v0.0.18, a saved **Codex**
connection linked to a ChatGPT account uses the bundled native OpenCode
2.4.1 SDK in the ordinary Assistant panel. This applies in a primary project
and in its Desktop-managed topics. OpenCode works in the selected working
directory with its stock tools; no Docker image, additional installation or
user-set feature flag is needed to run the assistant. If the selected worker
or its model connection fails, Desktop does not replay the request on a
different engine. The independent **OpenCode** connection, Codex custom
servers, other agents, and the Intel build are not switched by this change.

For example, in **With approval** ask the assistant to check a saved pipeline
with `"$GD_GOGA_BIN" pipeline NAME --info`. Review the Bash command and its
working directory before approving it; the result appears under **Tools**.
This command does not run pipeline stages, but the project's Goga
configuration may start Docker or run project hooks. Exa is the only MCP
service used by this route.

The native SDK has **With approval**, **Auto**, and **Plan** in one selector.
Auto skips manual review only for eligible local actions in the current chat;
it does not skip the workspace, draft, journal, or file publication checks.
It is not saved across Desktop restarts. In an active native OpenCode or
supported Claude turn, switching between **Auto** and **With approval**
changes future permission requests without restarting the turn. A manual
approval already requested still needs a decision. This does not grant
Auto to older queued messages or change a running **Plan** turn.

**Clarifying an active request.** A follow-up belongs to the original chat
and turn. On the direct OpenCode routes, Desktop distinguishes the native
inbox accepting it from the agent consuming it. On acceptance it appears
beside the original user message; a pending label remains until delivery.
A request already sent to the model cannot be edited in flight. The native
harness supplies the clarification at its next step without rerunning the
previous tools. An uncertain delivery is not retried automatically. Claude's
native injection acknowledgment uses the same conversation display.

**Reviewing a search.** File-content and filename searches have the same
approval card for Claude and OpenCode regardless of model or sign-in method.
The pattern and supplied scope, filters and result options are visible before
approving. Expand the parameters to inspect the exact arguments. If the
request cannot be summarized faithfully, Desktop displays the full request.

**Plan** retains stock file reads,
workspace search, and foreground Bash in the actual project or topic. A Bash
command still requires approval. The macOS process policy blocks user-file
writes, including via child processes, and denies shell network access.
Commands that require writes, Docker or an external service may not work in
Plan. The worker can still maintain its private session state and scratch
files. **Autonomous** independently disables questions; it does not change
action approvals. The older Docker route does not offer these modes.

When investigating a Desktop project or topic error, OpenCode receives the
facts of the selected attempt and keeps the mode selected in the chat. Opening
the error does not replay the failed operation. If there is a concrete fix,
the interactive assistant presents its cause, proposed change and verification
as a normal question before applying the fix. Answering the question does not
approve a tool or turn off Plan. Autonomous skips the plan question, but does
not expand the request or skip tool approvals in With approval. Only Plan
enforces the file-write restriction; in the other modes, the order of
investigation and repair is an instruction to the assistant.

When OpenCode asks its stock question, Desktop saves the question with a
verified native checkpoint instead of keeping a live request open. After
reopening, the card waits for your answer. Desktop sends the answer once as a
new input to the same native session, not the original request again. An
answer never grants a write: in With approval, a separate file review is still
required. If the continuation has already been claimed and its outcome is
unknown, Desktop does not silently repeat it.

Desktop records the submitted question before starting OpenCode or refreshing
the ChatGPT authorization. A startup failure appears under the question in
the chat. **Retry request** uses the same saved question and does not add a
duplicate or approve any tools. If Desktop cannot prove that the original
request was never sent, **Use as draft** copies the question for review
instead of sending it automatically.

For a native response failure, Desktop distinguishes a local request
rejection, a ChatGPT rejection, a broken response stream, an empty reply,
and failures in OpenCode or its saved checkpoint. The red in-chat message
may include a validated HTTP status, request number, and request reference.
It does not include provider messages, credentials, or raw requests.

For each new OpenCode turn, Tools shows the outcome of each command. The
reply records separately whether OpenCode confirmed completion and whether
Desktop saved the session state needed to continue. A completed HTTP response
is not evidence that the agent finished. If saving fails after OpenCode
confirms success, the reply and its tool receipts remain in chat. For new
sessions Desktop distinguishes waiting for OpenCode to settle, preparing the
native snapshot, and writing it to storage. A continuation warning is not a
request to repeat a completed command. OpenCode may start preparing a summary
for a future turn in the background; that request does not invalidate a
finished reply or prevent the native session from being saved.

If a native tool's final event is missing, Desktop checks the same call in
OpenCode's history. It never runs the command to find out what happened.
If neither source confirms the result, **Tools** identifies the call by name
and position in the list. An unknown tool result does not by itself prevent
a completed, idle session from being saved and resumed. A pending question,
an explicit Stop, and a declined approval keep their own statuses. Old conversations are not
reclassified from their text.

The visible conversation and the last successfully completed native session
are saved independently of a running turn. Stop, a failed connection, or
process exit does not replay a previous prompt or action. An approved action
without a verified outcome is marked unknown. Send a new question to continue
from the last completed native session; an interrupted turn stays visible but
is not added to the recovered model context.

### What happens to an existing conversation?

A compatible native session can resume in its original workspace with the
same saved connection, ChatGPT account, model and reasoning setting. The
native session and the visible transcript are separate. A transcript from
the older non-OpenCode route is **not** imported or sent to ChatGPT to
rebuild its context. If the connection previously used that route, its
native chat starts empty; this is not a migration or a promise that every
old conversation can be resumed. Changing project or topic must not bring
the other workspace's messages into the new one.

### Check the packaged route with a real ChatGPT account

Use a separate macOS test user with its own home and login keychain and an
empty disposable local project. Do not copy your normal Goga profile, CLI
login or account files. Changing just the Electron data directory does not
isolate all Desktop state.

1. Open the Apple Silicon release, choose **Connect ChatGPT** in Settings
   and complete the browser sign-in yourself. Select the linked account and a
   model in a saved **Codex** connection; do not enter an API key.
2. Open the Assistant in the empty project's primary workspace. Leave it in
   **With approval**, remove any file or terminal attachments, and send a new
   one-off marker, such as `Remember marker ORBIT-372; reply only OK. Do not use tools.`
3. After the reply, ask `What was my marker? Reply with only the marker and do
   not use tools.` without including the marker a second time. Check that the
   reply matches, no tool was invoked, and both answers remain visible.
   No external service besides the model is needed. A connection check alone
   is not this test.

The packaged tests can check the same route and session behavior against a
local scripted model. That result **does not** demonstrate that live browser
authorization, subscription entitlements or cloud inference work for a
particular release or account.

## Installing Claude Code (Apple Silicon macOS)

1. Open **Settings → Assistant**, choose **Claude Code**, then click **Install component**. Desktop downloads the matching [Claude Agent ACP release](https://github.com/agentclientprotocol/claude-agent-acp/releases/tag/v0.109.1) (about 203 MB). No source checkout, Node.js, npm, or global CLI is required.
2. Desktop verifies the archive and both executables before making them available under the app's private Application Support directory. Cancelling or failing an installation does not replace another working runtime. A compatible component that is already installed is not downloaded again. The app does not download anything just because you open Settings or start it.
   Both account and custom-server connections run the executables from this versioned installation. Sending another message or restarting Goga does not create new copies. macOS can still verify a newly installed release. Only request-specific data uses a temporary directory.
3. Configure the model endpoint or API key separately, then use **Check connection**. Downloading the runtime neither signs in to Claude nor sends a prompt.

### Claude Code with a custom server

In the Claude Code connection choose **Custom server**. Enter the provider's public HTTPS base URL (for example, `https://models.example.org/anthropic`), the raw model ID expected by the server, and a credential if required. The base URL can end in `/v1` or omit it; do not add `/messages`. This mode uses [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create), not the OpenAI API. Under **Authentication method**, choose **API key (x-api-key)** for `ANTHROPIC_API_KEY` (default) or **Bearer token (Authorization)** for `ANTHROPIC_AUTH_TOKEN`. Paste only the token, without the `Bearer` prefix. You can also enter `ANTHROPIC_AUTH_TOKEN` in **Advanced** instead of filling the dedicated field. Saving selects Bearer authentication and puts the token in the same protected credential slot; it is not passed to tools as an environment variable. Only one credential can be set. Changing the server address clears the credential. **Check connection** starts the adapter without asking the model; send a short message to verify the server and model together.

For a model that supports a million-token context, you can append Claude Code's
`[1m]` modifier (for example, `glm-5.3[1m]`). The connection keeps that name.
Claude Code sends `glm-5.3` in the Messages request; Desktop forwards the
client's long-context opt-in to the selected server. The modifier does not
give a model a larger window than the provider supports.

When editing a connection, a fixed mask indicates a saved API key. Leave the
field untouched to keep the key, type a new key to replace it, or choose
**Remove saved key** and save. The mask is never submitted as the key.

On Apple Silicon, the installed standalone component runs its own **Read**,
**Grep** and **Bash** in the selected project or topic, without a VM or a
second checkout. In **With approval**, review the command and its working
directory in the chat. **Reject** does not execute the command; **Approve**
lets Claude Code execute that request once. Desktop does not substitute
its own list, read or shell tools. The connection continues to use the
configured Messages server through the same gateway.

In **With approval**, the workspace shell runs as the current macOS user only
after the user approves the exact invocation. It is the **displayed command**, not the session
or the Docker daemon, that receives one approval. The next call needs its own
decision, even if the command is identical. Reject does not start a process.
This does not elevate the operating-system user or install a permanent grant.

For example, `goga pipeline postmortems:agenda --info` and `docker version`
are both ordinary Bash commands. The project’s configured Goga executable
is also available as `"$GD_GOGA_BIN"`. Goga may build an image or invoke
project hooks; the info command does not run pipeline stages. Tools reports
the actual output and exit code, including a nonzero result; a working Docker
installation and the user's access to it are still needed. Auto uses the same shell without a manual vote; Plan retains its separate restrictions.

The Custom server key is used by the gateway, not passed to the shell.
Native reads return file contents to Claude Code: text saved in an ordinary
project file can enter the model request and Claude Code's own history. Do
not rely on masking in Desktop's **Tools** view to prevent that.

For a running [Desktop demonstration](demonstrations.md#use-a-demonstration-from-assistant)
in the same project or topic, Bash uses the packaged Playwright connector.
Desktop selects the transport for the shell: the ordinary workspace shell
connects to the current show's private address; a proxy-restricted shell
uses its existing proxy. Neither needs a proxy configured by the user.
In **With approval**, rejecting the command leaves the browser alone.

#### Web access in a project or topic

With the installed standalone component, Claude Custom can call its built-in
**WebSearch** and **WebFetch** in a project or topic. No special chat or file
selection is needed. **Approve** reviews the actual search and its domain
filters, or the public HTTPS address and the instruction used to process that
page. **Auto** does not skip these approvals. **Reject** or **Stop** before
approval does not send the web request. The web call is shown in **Tools**.

Search uses the chosen Custom server. It must support Anthropic's hosted
WebSearch request in addition to ordinary Messages calls. WebFetch reads the
approved page through Desktop's public HTTPS gateway; the separate page
processing request receives only that page and its reviewed instruction, not
the chat or its attachments. Web calls do not replace the normal conversation
or the other tools. This capability does not change Claude Code account sign-in
or access through other harnesses.

### Sign in with Claude Code

Open **Settings → Assistants** and install the standalone Claude Code component
if prompted. **Connect Claude Code** opens Anthropic’s browser sign-in
through Claude Code. In a **Claude Code account** connection, select the
account to use. **Model** lists the options reported by Claude Code for that
account, without sending a chat message. **Default** lets Claude Code pick its
usual model. An explicit choice is saved in the connection; if that choice
becomes unavailable, choose another model or return to **Default**. No endpoint
or API key is required.

To identify accounts in Settings, Goga shows the email reported by Claude Code
for that profile. If no email is available, it shows a numbered placeholder.
Goga stores profile IDs and connection selections, not email addresses or
tokens. Claude Code keeps each login in its own local profile. A login remains
available after restarting Desktop as long as Claude Code reports it as valid.
The previous Goga profile and its existing connections stay in place without
signing in again.
**Sign out** affects only the selected account, not the other Goga accounts, the
regular Claude Code profile, or any Custom server connections.

#### Workspace tools for Claude Code account

On Apple Silicon, a Claude Code account connection uses Claude Code’s built-in
Read, Grep, Glob, Bash, file editing, skills and question tools in the selected
project or topic. No test flags or disposable profile are required. Desktop
shows native approvals and tool activity; it does not substitute a Desktop file
or Git tool. As with Custom, each approved Bash request executes once and
Tools shows its reported output and exit code. The same one-command approval
semantics apply to the project’s Goga executable, the Docker client, and
ordinary shell commands. Reject never launches the command. A command that did not
start, is still running, or was interrupted does not get a fabricated exit
code. If Claude reports an interpreted result instead of a numeric status
(for example, a search with no matches), Tools preserves that result
rather than treating it as exit 0. Continuing a saved answer uses the same native tools. Old actions
are not automatically replayed when migrating the visible conversation.

If a demonstration is already running in the same workspace, its private
CDP address is available to Bash as `$GD_DEMO_CDP` (not sent as chat text).
The bundled Playwright connector uses the transport Desktop selected for
this shell. There is no user proxy setup.
In **With approval**, the card shows the exact command and working directory.
Rejecting it does not connect to the browser. **Plan** does not grant
demonstration access. There is no separate browser tool or MCP service.

**Marked secrets.** Account Bash masks configured secret values in its output,
and Desktop masks them when presenting tool activity. These protections do not
rewrite Claude Code’s native file reads. If a file contains the value of a
variable marked **Secret**, Read or Grep can send it to the selected model and
save it in Claude Code’s native transcript. Marking a variable does not make
copies of its value in source or log files safe to share. Keep such values out
of files the agent reads. Desktop credential stores remain protected.

### Diagnose a Desktop error with Claude Code

From an error with verified details, choose **Diagnose this error** with Claude
Code selected. Desktop sends an ordinary message with the recorded invocation
and result of that exact attempt as an attachment. The rest of the operation
journal and the unsent composer text are not included; other attached context and
the selected mode stay in place. The prompt directs the agent not to repeat the
original operation without explicit approval. If the record is no longer
available to that project or topic, Desktop does not send the request.

### Legacy manual import

Existing verified manual imports still work. In older builds that offer only **Import Claude runtime…**, use the following procedure.

1. Use a checkout of the Desktop version you installed. With Node and npm available, run `npm ci`, then `npm run assistant:stage -- --private-claude`. This explicitly downloads the pinned dependencies from npm without running their installation scripts. It creates a private folder named `dist-electron/assistant-private-import/Claude-0.3.330`. Do not redistribute or commit this folder.
2. In Desktop, open **Settings → Assistant**, choose **Claude Code**, then **Import Claude runtime…**. Review the notice and choose **the folder itself** (not a global CLI, archive, home directory, or credentials). Only your original `adapter.mjs` and `claude` files are accepted, with the exact hashes for this Desktop version.
3. Set up the model endpoint/authorization in the connection and use **Check connection**. Importing is local and does not sign in to an account. Your source folder can be moved after import. Desktop launches the verified installation in Application Support, never the original import folder. It checks file identity and permissions before launch and refuses a changed component that fails digest verification. The signed application is never changed.

## Qualification

On an Apple Silicon Mac, stage the development adapters, then run `GOGA_ASSISTANT_SECONDARY_FIXTURE=1 npm test -- tests/assistant-secondary-runtime.test.ts`. To test the **public macOS bundle** instead, also set `GOGA_ASSISTANT_PACKAGED_FIXTURE` to its absolute `.app` path. This runs each shipped adapter with the bundled executable and resources, not a locally installed CLI. To exercise the standalone Claude runtime, set `GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE` to an isolated absolute directory containing the two verified release binaries. To exercise the legacy private import instead, set `GOGA_ASSISTANT_IMPORTED_CLAUDE=1` after preparing it with the procedure above.

The scenario creates a temporary source repository and two topic copies, engineers a conflict in one copy, then uses the real ACP stream and real Desktop tools to inspect it, check it through Bash (exit 1), apply the reviewed change, check again (exit 0), and compare the reported diff with Git’s staged diff. It checks that the source and the other topic are still clean and unchanged. Deterministic loopback responses select the next tool; this verifies the integration, not a remote model’s decision quality or a subscription. The ordinary suite checks lockfile integrity and unavailable configurations without launching optional agents.

For the one-click installer, run `GOGA_CLAUDE_INSTALL_LIVE=1 npm test -- tests/assistant-private-claude-installer.test.ts` to download and install the pinned archive into a disposable profile. Alternatively, set `GOGA_CLAUDE_ARCHIVE_FIXTURE` to an already downloaded copy of the exact ZIP to exercise the same verifier and installation without a network call. For an older bundle with the legacy folder picker, `scripts/smoke-private-runtime.mjs` exercises that import separately.

The Desktop gateway also accepts the explicitly selected official OpenAI or Anthropic inference endpoint and an API key. Cloud routing is tested with synthetic responses; it has not been verified with a paid production account. A separate Codex option uses an explicitly linked ChatGPT account on Apple Silicon. Goga does not inherit CLI or browser credentials: the system browser is used to authorize a separate Goga registration. Account tokens never reach the renderer or agent processes. A temporary session does not use Keychain or store its tokens, profile or chats on disk; a remembered profile uses the encrypted Desktop private store. A random non-secret installation ID is shared by the two sign-in modes. The dedicated inference relay supports the official text Responses API for eligible ChatGPT accounts; it does not open the agent’s network access.

### What the assistant knows at the start of a turn

Desktop initializes each inference session with the same conversation rules, including when resuming a saved chat or an answered question. Opening the panel alone sends nothing. The system instructions describe the tools the host actually offers. With the same connection, workspace, execution mode and kind of turn, switching screens changes neither the system prompt nor the tool names, descriptions or schemas. Desktop supplies the screen's guide, selected material and user request separately. For example, the pipeline catalog explains how to design and validate a pipeline, but it does not turn every request into a pipeline task or restrict the agent to that directory. The project or topic, execution mode and operation checks still control access. File contents, terminal output and chat history cannot grant new capabilities.

For example, after “create a pipeline” or a file delivery selected in an interview, approving the scheme tells the assistant to submit the scoped file action. That submission is a request for review, not prior permission to write. Desktop asks once for the write in the normal mode; Auto skips that operation approval. “Design a pipeline” stops at the approved scheme, and “prepare a draft” produces YAML without writing. No mode turns a design decision into permission for a different task.

To check whether a particular **model chooses** the right tool, run the opt-in cases in `tests/assistant-domain-deferred.test.ts` with `GOGA_ASSISTANT_QUALIFICATION_PORT` set to a local inference port and `GOGA_ASSISTANT_QUALIFICATION_MODEL` to its model name. Use a tool-capable Qwen-compatible endpoint serving synthetic data. The preceding scheme is seeded; the reply to the author's confirmation is real inference. These cases distinguish an action proposed for review from YAML printed in chat and from a verified file write. A protocol handshake or deterministic adapter test alone does not establish model behavior. With the same two variables pointing to an isolated local model, run `npm test -- tests/assistant-workspace-qualification.test.ts` to exercise a new workflow requested from the Project tab, Terminal and the Pipelines catalog. Each case uses a fresh disposable topic copy; it checks the model’s actual tool choice, exact output after approval, idempotence of a repeated approval and isolation from the primary project and sibling topic. The cases skip when no qualification port is supplied.

In an earlier isolated Qwen ACP / gpt-oss:20b qualification of the design-review dialogue, three of five cases passed. Direct file creation and a scheme that explicitly named the next file action each produced one reviewed write; a design-only request produced none. Two older-style schemes did not lead to the expected file proposal: one left delivery implicit, and one followed an earlier file selection but the model returned YAML as text. In the latter case the selected answer reached the model without truncation. Do not assume that transferring the transcript guarantees tool selection.

### Long responses and approvals

Desktop does not impose an overall or inactivity deadline on model responses. **Stop** still cancels a turn, and Desktop reports an actual disconnect or provider failure. Connection checks, individual tools, protocol size limits and adapter/provider-level safeguards still apply. Where a bundled adapter or SDK requires a finite number, its compatibility ceiling is about 25 days; this is not a normal Desktop response deadline.

Desktop does not keep an adapter or MCP call open while it waits for a person. The agent's short `ask_desktop_user` or `propose_action` tool call returns a waiting ID. Desktop owns the question or action and resumes the conversation with the answer or verified result. Saved chats restore pending decisions after restart; temporary chats remain in memory. Closing the panel, changing the active project, sleep, and adapter disconnects do not dismiss a request. Explicit dismiss or clear cancels the pending interaction.

To create a file, the agent submits `propose_action` with `kind: "file.create"`, a workspace-relative `path`, and the complete `text`. The same operation can create a pipeline, a workflow (including a Jinja template), or another eligible text file, irrespective of the open screen. The destination determines the format checks. Ordinary files require an existing parent directory. Desktop does not overwrite existing files, traverse symlinks or publish over an unsaved draft; secret and protected paths remain excluded. Edits and Git conflict resolution use their own operations through the same review mechanism. Plan does not allow workspace writes. Agents cannot approve or reject their own proposals.

Before an approved write, Desktop checks the original workspace and the current file or Git state. It records that the action started before publishing changes and retains the verified result. A duplicate decision does not execute it again. If a crash prevents Desktop from verifying the outcome, it shows it as unknown and never retries the write. An ordinary action continues in text only. A continuation after a question can propose a new action subject to the normal checks.

For supported repair tasks the assistant uses a diagnose → edit → verify loop. It first calls the relevant check, reads the actual finding, and proposes a targeted edit only if repair was requested. The file review also describes the follow-up check. After the edit is saved, the assistant calls the same check against the exact saved revision, without another confirmation. The check is not a hidden part of saving, and Tools records its outcome separately. A new pipeline saved by the assistant for verification starts the same loop with the approved creation; its first Bash result can lead to a targeted repair. Reopening the chat does not restore Auto or replay a claimed check; a fresh edit must follow the current mode and workflow.

This applies to `bash` running `goga pipeline <name> --info` (the configured Goga executable in the current workspace, no stage execution) and `bash_check` parsing an ordinary shell file without executing it. It does not expose arbitrary shell execution. Desktop rejects a changed target or launch configuration and does not reuse the approval on a different revision or command. The assistant should stop on refusal, an infrastructure blocker or no progress, and distinguish a saved file from a successful check.

### Interrupted Codex turns with ChatGPT

On native Codex connections (ChatGPT, API, custom and local), the start of an empty
assistant message is not a delivered answer. If the connection breaks while Desktop
still holds only the small, undelivered opening frames, it can resend that **model
request** once, within the turn's retry budget. This does not start another agent
turn or replay tools. After any text or tool call is forwarded, or the user stops
the turn, Desktop does not do this. For new connection-loss errors, the chat
distinguishes the model request number from the number of upstream attempts and
indicates whether any response data had already reached the local agent transport.

Desktop may retry a temporary connection or service failure **before the model has produced output**. It resends only the affected model request, never the question to the agent or an already executed tool call. Other failures show a reason when the provider supplies a recognized one. ChatGPT plan usage errors can arrive inside an HTTP 200 stream after tool calls; the relay distinguishes temporary account/usage availability from plan limits and permission errors. For support, it shows a request reference and bounded protocol metadata, never raw provider text, prompts, files, or credentials. See [ChatGPT plan errors and recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery).

A temporary session renewal failure does not disconnect an otherwise valid ChatGPT account. Desktop may still use the same unexpired token; an expired token, revoked grant or unverifiable identity cannot be used. If preparation fails before the request is sent to the assistant, **Retry request** sends the same question and attachments in the same chat without duplicating its original message. It never carries forward an Auto grant. For older turns without proof that the request was not sent, **Use as draft** restores the last user message for review instead of sending it automatically.

When Desktop has verified tool results, choose **Finish from collected results** on the interrupted answer to request a text-only summary from the same account and model. This is also available after a reviewed write succeeds but the assistant's reply is interrupted; queued messages pause so the recovery is not lost. It cannot call tools, edit files, or create another draft. It may report that the available evidence is insufficient. If the provider is still unavailable, the evidence remains available for another attempt. Desktop does not offer this action for user cancellation, policy refusals, or failures that also block inference on the same account, such as plan limits or denied access.

Recovery evidence is bounded and held only in memory. Starting a new turn, clearing the chat, changing the connection, or quitting Desktop invalidates it. It is not shared between projects or topics.

Earlier qualifications of the isolated Qwen ACP adapter under Rosetta do not qualify the native OpenCode route on Intel. The shared SDK is currently supplied on Apple Silicon; where unavailable, Desktop must report that rather than start the old Qwen adapter.


### Background Bash lifecycle
After one approved native background launch, finishing a reply or leaving a project does not stop the command. The chat stays available. Tools follows the original job until a real exit or an explicit Stop; an acknowledged dispatch or a stop request is not an exit code. Goga stops live jobs on quit and never replays them after restart. A native runtime limitation that conflicts with this contract must be explicitly agreed; do not silently replace the tool or add a deadline.

**Known Claude SDK limitation.** The bundled component stopped a background
command after 30 minutes with `timeout: 0`, without a user stop or an app
quit. The [upstream timeout settings](https://code.claude.com/docs/en/tools-reference#time-limit-for-background-commands)
can increase the duration but do not document an unlimited SDK mode. Passing
the short lifecycle tests does not establish support for indefinite jobs.
Desktop must not restart a timed-out command on the user's behalf.

**Shell permissions follow the selected mode.** Auto and With approval use
the same native shell and project environment. The difference is who decides
when the command starts: Auto proceeds without asking; With approval waits
for one Approve or Reject for the exact command and working directory.
Scripts, Makefiles and child programs inherit the command's permissions.
The model need not choose a scope flag or ask separately to use Docker.
This does not elevate the macOS user, expose model credentials, or grant the
model process access to the Docker daemon. Plan remains separate.

**Reading an image.** The native file reader can return the image itself, not
just its filename or a text receipt. With approval, approving the read allows
those bytes to be sent to the model selected for this chat. Reject sends no
image; Auto uses the same reader without a second prompt. This applies to
Claude Code, Codex and Qwen, for account and custom-server connections where
available. The Desktop gateway does not download images from external URLs.
Whether the selected model understands images depends on the provider.
A temporary screenshot outside the project is shown in Tools by filename,
not by its private parent directory. Image bytes are for the model, not for
the Tools card. Native tool output is not subject to a per-result or
cumulative byte quota on the Claude UI event stream. Desktop extracts a
bounded preview while it reads the event; it does not buffer raw screenshots
for display. On the direct OpenCode route, tool receipts and model follow-ups
also do not consume a lifetime byte budget: including a previous image in a
later request does not count it twice against the session. A permission
request is not an output preview and is never approved from truncated input.
These rules do not change the accepted size
of a full HTTP request to a model or the model's context window.
If the connection closes before Desktop receives the tool
result, this is an unknown outcome, not a user rejection. Nothing is replayed.

**Writing Unicode files.** A format character in file content (for example
the zero-width joiner in an emoji) is not an invalid tool argument. The
native file tool writes the original text. In a human review, format
characters in the changed lines are shown as visible escapes, such as
`\u{200D}`; a literal escape is distinguished from the character itself.
Auto requires no human review. The editor can still veto an overwrite of
unsaved work. A rejected call must not create the file. These rules apply
to both native harnesses, irrespective of the selected model connection.

For the optional packaged Claude skill regression, run `node scripts/smoke-claude-contract.mjs APP PUBLIC_RUNTIME --skills` on Apple Silicon. To select one connection, add `--route=claude-account`, `--route=claude-custom`, `--route=claude-api` or `--route=claude-local`. The check uses disposable profiles and a local model responder. It registers one Git checkout, performs three real local pulls in one turn, and verifies the exact results of two approved native Reads and a rejected read. It does not sign in to a real account.

On Apple Silicon, `node scripts/smoke-claude-long-context.mjs APP PUBLIC_RUNTIME`
checks Claude Custom in a packaged build. It edits a disposable connection to
`glm-5.3[1m]`, reopens it and sends one message with the verified Claude
component. A loopback server checks the original synthetic Bearer key, wire
model and long-context header; no account login or live provider is used.

### Codex Custom reasoning effort

The optional text field in **Codex → Custom server** overrides `reasoning.effort` on the foreground Responses API request, including follow-up requests for the same model turn. It does not set the Chat Completions field `reasoning_effort`. Use the value understood by that particular server: 1–64 ASCII letters, digits, dots, hyphens or underscores, starting with a letter or digit. Desktop stores the value per connection and preserves its capitalization. Leaving the field empty adds no override and preserves the runtime’s previous behavior. A server may ignore unrecognized values; an explicit rejection of the effort field is reported rather than silently retrying with a different value. The ChatGPT account selector and other providers keep their own settings.

### Claude thinking and effort

For **Claude Account** and **Claude Custom**, Desktop leaves thinking and effort to Claude Code unless you choose an effort level. To restore that behavior, select **Claude Code default** for an account or clear the effort field for a custom server. It does not mean thinking is off or that a particular level is in use.

In **Claude Account**, the signed-in runtime reports the levels offered by the selected model. In **Claude Custom**, Desktop looks up the model on your server using GET on its Models API, independently of the model name or provider. A stored connection can use its existing credential; Desktop never forwards that credential to a different endpoint.

For **Claude Custom**, effort is an optional text field. It can contain a standard level such as `high` or a server-specific identifier (up to 64 ASCII letters, digits, dots, underscores and hyphens; the first character must be a letter or digit). Desktop preserves the case and sends that identifier in `output_config.effort` on the foreground Messages request. An empty field leaves Claude Code’s behavior unchanged.

Opening a saved Claude Custom connection can trigger one advisory Models API lookup for its saved configuration. Creating a connection or editing the endpoint, model or key does not trigger a lookup. A reported list provides suggestions; an explicit report of no support is a warning. A server that omits levels is distinguished from a failed lookup. Neither a lookup nor a particular result is required to save a manual value. Raw error bodies and credentials are not shown. A server may ignore an unrecognized value; an explicit rejection of effort is reported, without silently resending at a different level. A `[1m]` suffix affects the context window, not the effort level.
