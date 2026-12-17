# Git operations and recovery

Read this when changing a Git writer, working-copy resolution, run ownership, or the UI that reports an operation's result. The [agent guide](../AGENTS.md) covers general context isolation.

## Identify the operation first

A topic action in a card and a similarly named repository action in the header need not use the same command. Trace the actual handler and scope. For example, local sync into internal refs and the separate previewed apply to the current base are not remote publication. The explicitly named repository propagation action can synchronize the copy and publish the base. See [context sync](../src/host/context-sync.ts) and [repository actions](../src/host/repository-actions.ts). Keep the confirmation and the actual destination consistent.

## Topic Sync is not topic deletion

Header Sync exchanges the matching branch between the topic copy and the original project. A running terminal command is not evidence of a Git edit or an ownership change: Sync must neither inspect the terminal for idleness nor close it. Deleting the copy has a different lifetime contract. An active managed pipeline in the copy still blocks a merge into its working files.

For an incoming merge, derive the recovery paths from Git's result, not from every file under the copy. A fast-forward has a known target tree; with divergent commits, Git can generate destinations not present in either input (for example, after a directory rename). Check those paths for local collisions again before writing. Keep the index, owner and ref checks, verify the resulting commit, and pass that exact commit to the outgoing step. An unrelated ignored cache is not part of the operation.

## Delete a local branch in No Topic

The local branch list offers deletion for branches not checked out in any
worktree. Confirmation names the branch and its tip. Deletion does not switch
branches, discard working changes, remove a topic copy, or delete a remote
branch. Unmerged commits are not a veto: the confirmation warns about them.
Cancel does not write to Git.

## Delete a topic without a task

The Topics form requires a non-blank task. The topic selector can still create
a working copy without one. Deletion does not require inventing a task. If Goga
has no topic history in the original project, Desktop can delete the exact
confirmed local branch of a verified managed topic, not an arbitrary matching
branch and not a branch on origin. The existing cleanup flow handles the copy
only after primary removal is verified.

When the selected branch is checked out in the original project, the deletion
preview names the local base branch to switch to. The switch happens only
after confirmation and is blocked by unsaved working-tree changes, an
unfinished Git operation, or an occupied destination. After removal of the
selected topic, Desktop shows the original project without a topic.

## Check topic conflicts before exchange

Update, Sync, Propagate and Publish qualify a conflict against the exact topic
copy and pinned source commit before exchanging branches. A proven conflict
starts the existing journaled native merge or rebase **only in that copy**;
the original action stops before export, checkout changes in the original
project or publication. Continue and Abort only finish the local Git
operation. Repeat the original action explicitly to check and run it again.

Read retained conflicts from Git, not an error message or a renderer
confirmation token. For an admitted detached rebase, the Changes-only
resolver preserves the working copy's revision without enabling launches
or ordinary writes. Ref divergence without conflicted files, endpoint or
authorization errors, and disagreement between the local and remote base
are not topic file conflicts. If Goga would need to synthesize a different
effective base that Desktop cannot pin, stop instead of substituting one
of the base branches.

## Attach Changes to the assistant

The Changes icon adds one reviewable Git badge to the current project or
topic chat. A commit badge compares the checked whole files with HEAD; it
is not a staged-only diff. A conflict badge names the unfinished operation
and unresolved paths. It includes the three source sides and editor result
only for the focused text block, when available. Neither badge sends a turn
or provides authority to change Git state. Recapturing Changes replaces
only the previous Git badge, not unrelated attachments.

Before dispatch, revalidate the observed checkout and Git revision. If it
changed, keep the typed question and ask the user to attach fresh evidence.
`goga-git-conflict-resolution` is an associated bundled skill, not embedded
instructions or activation on click. Both Claude and OpenCode load it on
request through their existing tool channels. Resolving a file does not
continue a paused merge or rebase, or retry the original exchange.

## Change blocks in the Project editor

Select an added or modified line marker, or a deletion triangle, to compare
one block of the live editor with HEAD. Staging does not clear the markers.
The assistant action attaches the path, ranges and a snapshot of just those
removed and added lines to the current draft. It does not send the draft.

Commit and Roll back require separate confirmation. Committing an unsaved
block first saves that block, not the rest of the draft. A later Git failure
can leave this edit saved but uncommitted. The host recomputes the block
against the verified file and base and preserves independent staged changes.
If a saved or staged version overlaps ambiguously, review it rather than
silently replacing it or falling back to a whole-file operation.

A draft-only rollback stays in the editor. For a saved change, Desktop also
restores the affected lines on disk and removes the matching staged change,
if present. Rolling back all lines of a new file leaves the file in place.
Bringing a rolled-back block back into the editor does not stage or commit it.

## Commit drafts and previous Git operations

Selecting files and typing a commit message are local edits, not Git writes. A
background recovery check must not disable them. The host still checks the
actual journal and working copy when preparing and executing the commit.

If Git exited successfully after switching branches but Desktop could not
verify the result, Changes offers to review that **branch switch**, not retry a
discard. Keeping the displayed state requires a fresh confirmation for the
same working copy, revision, files and journal entry. It archives the original
evidence locally, without restoring files, switching branches, touching Git's
index, creating a commit or replaying the command. Commit remains a separate
action. An active Git operation or unverifiable record is not auto-cleared.

## Write and report a result

- [HostService](../src/host/service.ts) dispatches commit, discard and conflict save to `GitCommitCoordinator`, `NativeGitDiscardActions` and `NativeGitConflictActions`. Branch operations, merge, rebase, cherry-pick/revert and Goga handoff use the native journal. Shared action code for preview and admission must not introduce another executor or a Git-version fallback.
- Recheck owner, revision, the one-time confirmation, working tree/index and the identity of a paused operation before writing. A command's success flag cannot replace the journal, protective snapshot or readback.
- A service lock for an existing clone must not create or repair its directories or permissions. Never redirect the write to the primary project if ownership is lost. Sanitize errors from both the action and ownership release, including failures after a write.
- To mark a paused operation complete, verify the native result for the requested scope/action, process exit, survival of unrelated changes and cleanup of recovery data. Closing a window is not cancellation of an in-progress write.
- Merge, sequence, branch and handoff finalize recovery at the outer [native completion boundary](../src/host/git-native-completion.ts). A nested handoff must not finalize early. Commit, discard and conflict save keep their deferred cleanup guards. Unknown outcome, lost scope or unresolved cleanup means retaining recovery data and blocking automatic replay, not reporting success.
- For [run recovery](../src/host/run-recovery.ts), launch admission is not proof of a started lease. A test that acts on a running payload must wait for that payload's PID marker. A protected read during atomic lease replacement can fail closed; do not loosen link-count or ownership checks or infer that the process stopped.

When migrating tests, move the user-visible invariant to the actual native spawn, exit, readback or recovery boundary. Do not preserve obsolete HEAD/index pins or custom Git serialization just to retain an old fault-injection path. Replace each removed check with a verified equivalent. For fixture isolation and finite budgets, see the [CI guide](ci.md).
