# Working with projects, topics, and runs

A project is a local folder. In **No topic**, Desktop works in that original folder. A topic lets you work in a separate Git working copy. Before editing, launching, or transferring commits, check the project and topic in the header. If Desktop offers more than one working copy for the topic, select the one you intend to use. Use the copy button beside the path to copy the full folder path for the current project or topic.

## Keep Terminal open while you work

In **Terminal**, choose **Pin terminal to bottom** between the assistant and restart buttons. The section stays open, and the highlighted pin shows that the panel will appear below other sections, including a running dashboard. Select **Terminal** at any time to work with the same tabs at full size. There is no second panel on that screen.

Drag the panel’s divider to change its height. The arrow at the far right collapses the panel to one row or expands it again. Opening the full **Terminal** section does not change this setting: when you leave, the panel returns as you left it.

The panel follows the project or topic you open, including the owner of a run. The project header identifies the working copy; the panel does not repeat it. Home and the app’s general Settings hide the panel without unpinning it. Return to a project to see its panel in the same expanded or collapsed state. The project’s own **Settings** tab still shows the panel. Switching away does not move or restart a shell: when you return, you get its tabs, the selected terminal and its output back. For an unavailable working copy, the app does not substitute another project's shell.

**Unpin terminal** removes the panel without leaving the current page. Its sessions are still available in the ordinary **Terminal** section. Collapsing or unpinning does not stop a running command.

## Find and organize topics

Use the **Topics** tab to filter the table or board by year and search for a topic. Both views use the same list, which loads when you select the project. Desktop refreshes the selected project and year in the background; refresh pauses on Home and when the window is hidden. Use **Refresh list** when you need the latest state immediately. Topic operations require a Git repository.

## Move work between a topic and the original project

First commit the changes you want to transfer. An edited or saved file that has not been committed does not travel with a commit sync. The header acts on the selected topic; the topic card also offers local actions. Choose the operation by its destination:

| What you want | Action and effect |
| --- | --- |
| Exchange commits on the same topic branch | **Sync topic** in the header first brings commits from the original project's topic branch into the working copy, then sends the result back to the original project. This does not publish to a remote server or merge the topic into the base. |
| Send the working copy's commits to the original project only | **Sync**, under **Transfer changes** in the topic card, sends commits from the copy to its branch in the original local project. It does not merge them into a different branch. |
| Apply the topic locally | **Apply to base…** in the topic card previews the target branch and affected files. Confirm to apply to the current branch of the original folder. Desktop does not switch that branch for this action; local changes, conflicts, or another operation can block it. |
| Bring changes from the base into a topic | **Update from base** uses the original project's base, checking its upstream if the branch is published, and updates the topic working copy. |
| Publish the topic branch | **Publish topic** sends committed changes from the working copy through the original project to its remote. |
| Merge the topic into the base and publish the base | **Transfer topic to base and publish** synchronizes the copy, runs Goga's propagation operation, and publishes the base. Unlike local apply, this may temporarily switch the original project's branch. Check the target before confirming. |

With **No topic** selected, the header's sync and publish actions target the original project's **current branch**, not a topic copy. A synced topic has not necessarily been applied to the base or published.

## Remove topics

Select the topics on the board or in the table, then choose **Delete selected topics**. Check the project, year, and list in the confirmation dialog. While the preview is being prepared you can close it or press Esc without deleting anything.

**Deletion is not just removing a card.** After Goga removes the topics and Desktop verifies the result, eligible working copies go to the system Trash **as whole folders**, including uncommitted, untracked, or ignored files and commits not transferred elsewhere. Preserve anything you need before confirming. If deletion cannot be confirmed, Desktop leaves the copies in place. Read the result to see which copies were kept.

**Clear topics** is a separate operation: Goga determines which topics to clear from the year and base branch, not from the current selection. Desktop checks the corresponding working copies separately and preserves copies with local data.

## View a large text file in Project

In **Project**, click **Only CODEMANIFEST and .usages** beside the file search box to show manifests, `.usages` and its contents, and the folders that lead to them. Search now looks only in this view. Click the filter again to restore the full tree; open tabs and unsaved edits stay in place.

Open a file from the **Project** file tree. Files up to and including 20 MiB open in full. For larger files, Desktop loads one part at a time. Use the end-of-file button to jump straight to the latest lines of a log. **Find in file** searches the whole file, not just the part on screen, and opens the part containing the match.

Files larger than 1 MiB are read-only in Project, including when the file opens in full.

## Edit a project document

Open [**Processes**](processes.md) to edit pipelines, workflows and project profiles. The project's **Settings** tab contains launch settings, configuration, the image and tools. In **Settings → Launch**, unused environment rows are ignored when saving or leaving. To pass a variable with an empty value, enter its name and leave its value blank.

In the Settings file editors, use the actions in the header to:

- **Rename** a tool YAML file without moving it to a different folder. Unsaved edits stay with the renamed file. Update references to the old name yourself.
- **Reload from disk** to read changes made in another editor. If you have a draft, Desktop asks before replacing it.
- **Expand document** to use the workspace for editing. Collapse it or press Esc to return without losing the selection or edit history.

When you leave **Project** or **Settings** with unsaved edits, Desktop asks whether to save them. Switching files inside the same section does not prompt. Before switching workspaces or preparing a launch, Desktop checks both editors in the current project and topic. **Continue without saving** keeps the drafts in Desktop; the pipeline reads the files on disk.

To save automatically on navigation, select **Don't ask again and save automatically**, then **Save and continue**. To restore the prompt, turn off **Autosave on navigation** in the app's **Settings → General**. If the on-disk version conflicts with a draft, Desktop stops navigation rather than overwriting someone else's edits. Global settings and personal profiles still require an explicit action to open their contents.

## Connect to an already running pipeline

Open **Runs → Connect pipeline** in the project or topic where you want to see the dashboard. Paste the local HTTP address, including the port, from the pipeline's `dashboard:` line, for example `http://localhost:52456`. Do not include a path, query parameters, or credentials.

Desktop checks the dashboard response and run ID. If it can verify that the dashboard belongs to a known run, it opens the existing run tab. Otherwise, a valid external dashboard opens as a separate session-only viewer. Its title comes from `flow_name`, or `run_id` if no name is available. The selected project or topic determines where Desktop shows the viewer; it does not establish the external process's branch, profile, or topic. Closing this external tab disconnects the viewer; it does not stop the process.

Use **Reload dashboard**, F5, or ⌘R/Ctrl+R to reload a run's web panel without rebuilding or restarting its process. A build without a web panel still has its output log.

[Back to Goga Desktop](../README.md)

See [Go to definition in Project](code-navigation.md) for navigation shortcuts and project prerequisites.
