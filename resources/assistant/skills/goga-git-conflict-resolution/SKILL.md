---
name: goga-git-conflict-resolution
description: Investigate an actual Git conflict, compare both sides, and draft or verify its resolution without advancing the operation.
---

# Resolve a Git conflict in Goga Desktop

## Establish what Git is waiting for

Identify the actual operation and its working directory: the original
project and each topic copy are different workspaces. An attached path or
selected block is optional evidence, not permission or a prerequisite.

Use ordinary Bash and Git in the current working directory. Start with
`git status --short` and `git ls-files -u -- <path>`, quoting the exact
workspace-relative path; without an attached path, inspect the unmerged
paths in the same checkout. Use full `git status` to distinguish an active
merge, rebase, cherry-pick or revert from a refusal before one started. A
failed Sync, Publish or Propagate alone does not prove there is a conflict.
If the state or selected range changed, re-read it; do not reuse a stale
replacement.

## Reconcile intent, not labels

Read the common base and both sides for the selected conflict from the
index: `git show ":1:<path>"` for base, `git show ":2:<path>"` for
current and `git show ":3:<path>"` for incoming. Use the ordinary file
reader for the editable working-tree result. Identify the real branch,
commit or replay step on each side from the operation.
In a rebase, the current side is the accumulated rebased state; the other
side is the commit being replayed. Do not guess which one is the user's
topic from “ours” or “theirs”. Keep the editable result separate from those
source versions. An unavailable version is not an empty file. Check whether
a missing side represents a deletion, move or rename before proposing text.

Identify what each side changes relative to the base. Combine compatible
changes, preserving unrelated edits and the file's conventions. When
incompatible behavior depends on a business decision not already made,
ask through the normal question channel if questions are enabled. In
Autonomous, choose a safe reasonable interpretation if one exists and
say what you assumed; stop if there is no safe decision. If the tool cannot
represent a binary, structural or otherwise unsupported conflict, explain
the actual alternatives; do not invent merge text.

## Offer, apply and verify separately

In Plan, use read-only investigation and propose the change without writing.
If asked for help or a draft, show the proposed resolution without writing
or staging. If asked to apply it, recheck the baseline, preserve unsaved
editor changes and use a focused file edit or patch through Bash with the
current mode's approvals. An ordinary editor tool may be used only when
it supports editing unmerged files; do not send a conflict to a tool that
cannot apply it. Do not try another tool after a permission rejection.

When the user asks you to resolve conflicts, stage each verified
resolution unless asked to leave the index unchanged. Staging is separate
from finishing the merge: use `git add -- <path>` for that file alone.
Follow the current tool approval mode without asking for duplicate
approval in chat. A successful edit does not prove that the index changed.
Verify the working tree against the chosen resolution and inspect the
index separately with `git diff --cached -- <path>` and
`git ls-files -u -- <path>`. Report remaining unmerged paths and the actual
result of any targeted verification. Leave Continue and Abort to the user.
Do not retry the original Desktop action, commit or publish as part of
resolving files.
