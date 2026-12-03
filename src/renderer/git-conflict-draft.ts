import {t as msg} from "../shared/i18n";
import {ChangeSet, Text} from "@codemirror/state";
import type {GitConflictDocument} from "../shared/git-conflicts";
import {unavailableConflictMapping} from "../shared/git-conflict-initial";
import type {ConflictDraft,ConflictBlockChoice,ConflictDraftBlock} from "../shared/git-conflict-initial";
export {openConflictDraft} from "../shared/git-conflict-initial";
export type {ConflictDraft,ConflictBlockChoice,ConflictDraftBlock} from "../shared/git-conflict-initial";
/** Call only after an explicit reconstruction decision; no worktree write. */
export function reconstructConflictDraft(
  document: GitConflictDocument,
): ConflictDraft {
  const generated = document.generated;
  if (generated.kind !== "text") throw Error(generated.reason);
  let end = 0;
  const ids = new Set<string>();
  const blocks = generated.blocks.map((source) => {
    const { from, to } = source.resultRange;
    if (
      !source.id ||
      ids.has(source.id) ||
      !Number.isSafeInteger(from) ||
      !Number.isSafeInteger(to) ||
      from < end ||
      to < from ||
      to > generated.text.length
    )
      throw Error(msg("git.invalidConflictBlockPositions"));
    ids.add(source.id);
    end = to;
    return { source, id: source.id, from, to, mapped: true, choice: null };
  });
  return { fingerprint: document.fingerprint, text: generated.text, blocks };
}
/** Use the real editor transaction, never a string search or inferred whole-file diff. */
export function editConflictDraft(
  draft: ConflictDraft,
  changes: ChangeSet,
): ConflictDraft {
  if (changes.length !== draft.text.length)
    throw Error(msg("git.thisChangeBelongsToAnotherDocumentVersion"));
  if (changes.empty) return draft;
  const text = changes.apply(Text.of(draft.text.split("\n"))).toString();
  const blocks = draft.blocks.map((block) => {
    let mapped = block.mapped,
      touched = false,
      replacementStart: number | undefined,
      replacementEnd: number | undefined;
    changes.iterChanges((from, to, fromB, toB) => {
      if (from === to) {
        if (from > block.from && from < block.to) touched = true;
        return; // Boundary insertions are outside this block and must survive application.
      }
      if (
        (from < block.from && to > block.from) ||
        (from < block.to && to > block.to)
      )
        mapped = false;
      if (from < block.to && to > block.from) {
        touched = true;
        // Exact per-change output coordinates exclude separate insertions at the
        // same boundary in this transaction. mapPos alone would absorb them.
        if (from === block.from) replacementStart = fromB;
        if (to === block.to) replacementEnd = toB;
      }
    }, true);
    const from = replacementStart ?? changes.mapPos(block.from, 1);
    // A zero-width slot stays a slot even when text is inserted at its anchor.
    const to =
      block.from === block.to
        ? from
        : (replacementEnd ?? changes.mapPos(block.to, -1));
    mapped = mapped && from <= to;
    return {
      ...block,
      from,
      to,
      mapped,
      choice: !mapped || touched ? null : block.choice,
    };
  });
  return { ...draft, text, blocks };
}
function requireBlock(draft: ConflictDraft, id: string) {
  const block = draft.blocks.find((block) => block.id === id);
  if (!block?.mapped) throw unavailableConflictMapping();
  return block;
}
/** Applying another side intentionally replaces only this mapped block. */
export function applyConflictBlock(
  draft: ConflictDraft,
  id: string,
  choice: ConflictBlockChoice,
): ConflictDraft {
  const block = requireBlock(draft, id);
  const insert =
    choice === "both"
      ? block.source.current.text + block.source.incoming.text
      : block.source[choice].text;
  const changes = ChangeSet.of(
    { from: block.from, to: block.to, insert },
    draft.text.length,
    "\n",
  );
  const next = editConflictDraft(draft, changes);
  const targetIndex = draft.blocks.indexOf(block);
  return {
    ...next,
    blocks: next.blocks.map((item, index) => {
      if (item.id === id)
        return {
          ...item,
          from: block.from,
          to: block.from + insert.length,
          mapped: true,
          choice,
        };
      const prior = draft.blocks[index];
      // Several absent base sections can occupy the same slot. Native block order,
      // not application order, determines where a preceding empty block belongs.
      if (
        index < targetIndex &&
        prior.from === prior.to &&
        prior.to === block.from
      )
        return { ...item, from: block.from, to: block.from };
      return item;
    }),
  };
}
export function resolveConflictBlockManually(
  draft: ConflictDraft,
  id: string,
): ConflictDraft {
  requireBlock(draft, id);
  return {
    ...draft,
    blocks: draft.blocks.map((block) =>
      block.id === id ? { ...block, choice: "manual" } : block,
    ),
  };
}
