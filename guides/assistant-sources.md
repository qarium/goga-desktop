# What does the assistant icon share?

Clicking the sparkle icon prepares evidence for the current conversation. It does **not** send it. Expand the attachment in the assistant panel to see the text, remove anything you do not want to share, then type your question. Choosing a new primary source in the same conversation replaces the previous one and keeps your unsent question, file fragments, and quotes. A suggestion in the empty input is a placeholder; press Tab to insert it.

## Review an edit across files

1. In **Project**, select lines in an open file and click its assistant icon. Repeat in another file or in a **Settings** editor. The fragments accumulate in one question for this working context.
2. Ask a question such as “Does the workflow still agree with the pipeline?” Only the attached excerpts are evidence. Each carries its relative path, line numbers and character range. Unsaved edits in the current buffer are included. **Remove all fragments** starts a new selection.
3. A caret by itself in the Project file browser attaches the whole file if it fits. In a Settings editor, a caret adds the whole file **only when a fragment batch already exists**. Otherwise the icon prepares help for that document type. To work with a large file, select a smaller excerpt. If selected Markdown preview text matches more than one place, select it in the source editor instead.

In the project's **Settings** tab, use the icon in an existing pipeline, workflow, configuration, Dockerfile, project profile or tool editor to get help with that document. **Accept into draft** changes the editor buffer, not the file on disk; use **Save** to write it. A reopened edit proposal can be applied only to the same open document, with the same original buffer and disk version. If either changed, inspect the suggestion alongside the current content; it will not overwrite your work.

Profile help can look up workflows from the same project or topic, including unsaved workflow buffers. A rendered run is not inferred from a workflow's declared default. The profile attachment describes keys and types, not scalar values; credentials and environment contents are withheld. A response based on a partial or redacted document is not a safe whole-file replacement. For an existing project profile, the assistant can instead propose adding a single new boolean flag, for example `options.fast: true`. Review the key and value, then click **Add flag to draft**. This preserves unrelated values, comments and formatting without sharing them or writing to disk. Replacement, renaming, environment/secret keys, aliases and flow mappings are not supported by this action. Personal profiles and personal configuration are not sources for these project settings editors.

If the editor or disk changed since the question was sent, the assistant does not replace the file. The conflict comparison shows the affected lines in the original submission (when available), the current editor, any newer disk version, and the proposal. When both versions are complete and the disk baseline still matches, review the combined result. Independent edits can be kept together. For overlapping lines, choose your version or the suggestion, or edit the result yourself. Transfer the reviewed result to the draft explicitly. If the file changed on disk, is masked, or also has unsaved changes in the Project file editor, use the normal editor to reconcile it first. The comparison never saves to disk.

## Change an existing pipeline

Ask from the pipeline editor to work with its current draft, or name the
pipeline from the catalog or general assistant. For a wording change, the
assistant checks that the stage still does the same job; it need not ask
you to design the pipeline again. For a new capability, it first works
out what the recipient should get, where the work fits, who performs or
reviews it, and what happens if it cannot finish. It asks about a decision
that matters, or checks an acceptance example, unless you already settled
the design or delegated the choice. **Auto** affects write approvals, not
design questions. **Plan** does not write.

Artifact placement follows the consumer: process-local files, durable project
documentation, an agreed location for another consumer, or topic history.
You can also ask for a review without applying anything. The assistant
compares the candidate with your request and current source, checks affected
handoffs and distinguishes static findings from actual runtime validation.
Requesting a static review does not run the pipeline.

### Check a saved pipeline

Ask “Check the saved debug pipeline” in the current project or topic.
Desktop uses the Goga executable from the project's launch settings and runs
`pipeline debug --info` in that workspace. This checks whether Goga can
describe the effective stages; it does not execute them. Goga may start a
container, build a missing image or run configuration hooks while doing so.
Desktop asks for approval unless **Auto** is on; **Plan** offers static review only.

When you ask the assistant to create, edit or fix a pipeline on disk, the
check is included by default when available; you do not need to request it
separately. You can explicitly ask to skip it. The approval shows both the
change and the check. Desktop checks the saved file only after the write
succeeds and reports the write and check separately. Expand **Tools** for
the check's exit code and all reported stage IDs. The assistant compares them
with the intended design and identifies missing or unexpected stages. A valid
empty list is a match only if the design expects no stages. A failed check
may include a diagnostic category and line/column. For an implementation
request, the assistant can inspect the relevant saved files and propose a
specific correction followed by a fresh check; it does not rerun stages. The check does
not validate unsaved edits, and a failed check does not undo a successful
write. If no check was performed, ask to check the saved pipeline; you do
not need to repeat the edit.

## Create a pipeline, workflow or project profile

To create a pipeline directly, open **Assistant** in a project or topic and ask it to create a new pipeline. Before writing, Desktop normally asks whether to create the specific file. With **Auto** on, it can write one new file without a confirmation click, subject to the same working-copy, existing-file and unsaved-draft checks. **Plan** cannot write. Creating a file does not start the pipeline. If the creation tool rejects the request, expand **Tools** to see the reason Desktop reported. Desktop checks the YAML syntax before asking to write. A draft or an unreadable reply from the model is never a file write.

For a pipeline draft, use **Pipeline catalog assistant** in the **Settings → Pipelines** toolbar. Its hints describe what you can ask; the sparkle in an open pipeline shows suggestions specific to that document instead. If a large file is not attached in full, select the lines you want the assistant to see. For a new workflow, use **Create a draft with the assistant** in **Settings → Workflows**. With **Plan** off, describe the intended file and review the suggested name and YAML. For a draft proposal, click **Create file** to save it in the originating project or topic. An old proposal in chat is a preview, not permission to write.

New project **Profiles** use a different flow. Start a named draft through the sparkle by **Create**, review any proposed buffer changes, and use **Save** when ready.

## Ask about the map, files or documentation

- **Architecture map:** use the icon in the map toolbar. It shares the displayed cells, directed relationships, and whether the slice is incomplete or stale. It does not read the neighboring contract or run schema generation again.
- **File tree:** prepare a question from the current directory. The default is search: the attachment lists paths, not file contents. Open a returned path to inspect it. To request a move, rename or removal, choose **Prepare file operations…**. Review the source and destination of each operation, then confirm. Only listed files are eligible; destinations must not already exist. Removal uses the system Trash. A changed file, unavailable destination or unsaved edit can prevent an operation; the review shows which operations completed.
- **Usages and History:** use the icon next to Refresh, enter your question, and select **Prepare sources for review**. Review the matched passages before sending. A returned source opens in the reader. Searches are bounded: no match means no match in the checked sources, not proof of absence across the whole project.

## Ask about a terminal without sharing a shell

Select previously printed, visible output in the current terminal, then click its sparkle. The selection may contain up to 40 lines and 4,000 characters; anything touching the current input line, wrapped input, or hidden scrollback is not attached. A finished session may offer completed visible rows without a selection. The icon cannot type into the terminal. Shared tab names do not merge terminal sessions across projects or topics.

For a failed operation, prefer the icon in the **actual error** to a general question: it preserves the operation, owner and available diagnostic for that attempt. Ordinary confirmations (such as file replacement before any error) do not collect diagnostic context.
