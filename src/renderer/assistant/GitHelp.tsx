import { useEffect, useRef } from "react";
import type { EditorView } from "@codemirror/view";
import type { ScopeRef } from "../../shared/context";
import {
  assistantGitContextSchema,
  ASSISTANT_GIT_CONTEXT_BYTES,
  type AssistantGitContextItem,
} from "../../shared/assistant-git-context";
import { isAssistantWorkspaceLocatorPath } from "../../shared/assistant-workspace-path";
import type { GitWorkspaceSnapshot } from "../../shared/git-workspace";
import { t } from "../../shared/i18n";
import { readRequest } from "../read-request";
import { supportedConflict, type GitConflictsState } from "../useGitConflicts";
import type { useGitCommit } from "../GitCommit";
import { documentScopeId } from "../settings-documents";
import { AssistantIcon, type AssistantSource } from "./AssistantContext";
import { cleanEvidence } from "./compose";

const changed = () => Error(t("assistantErrors.gitContextStale"));
const unavailable = () => Error(t("assistantErrors.unavailable"));
const byteLength = (s: string) => new TextEncoder().encode(s).length;
const size = (v: unknown) => byteLength(JSON.stringify(v));
const safeText = (s: string) =>
  cleanEvidence(s).replace(
    /[\x7f-\x9f\u202a-\u202e\u2066-\u2069\uFFFD\p{Cs}]/gu,
    "",
  );
const safePath = (p: string) =>
  isAssistantWorkspaceLocatorPath(p) && !/[\x00-\x1f\x7f\u2028\u2029]/u.test(p);
type Props = {
  owner: ScopeRef;
  snapshot: GitWorkspaceSnapshot | null;
  blocked: boolean;
  visible?: boolean;
};
type Commit = Extract<AssistantGitContextItem, { kind: "git-commit" }>;
type Conflict = Extract<AssistantGitContextItem, { kind: "git-conflict" }>;
function useLive<T>(props: T) {
  const live = useRef<T | null>(props);
  live.current = props;
  useEffect(() => {
    live.current = props;
    return () => {
      live.current = null;
    };
  }, []);
  return live;
}
function sameScope(a: ScopeRef, b: ScopeRef) {
  return documentScopeId(a) === documentScopeId(b);
}
function sameSnapshot(p: Props, s: GitWorkspaceSnapshot, owner: ScopeRef) {
  return (
    !p.blocked &&
    sameScope(p.owner, owner) &&
    !!p.snapshot &&
    sameScope(p.snapshot.scope, owner) &&
    p.snapshot.revision === s.revision &&
    p.snapshot.operation === s.operation
  );
}
function validator(
  owner: ScopeRef,
  s: GitWorkspaceSnapshot,
  current: () => unknown,
) {
  return async () => {
    if (!current()) throw changed();
    const fresh = await readRequest("readGitWorkspace", owner);
    if (
      !current() ||
      !sameScope(fresh.scope, owner) ||
      fresh.revision !== s.revision ||
      fresh.operation !== s.operation
    )
      throw changed();
  };
}
// Reserve enough space for per-file metadata, omission counts and a focus path,
// *before* asking the host to read any file bodies. Never open a protected path.
function allowed(paths: readonly string[], snapshot: GitWorkspaceSnapshot) {
  const entries = new Map(snapshot.files.map((f) => [f.path, f]));
  const normalized = new Set<string>();
  const result: string[] = [];
  let cost = 0;
  for (const path of paths) {
    const file = entries.get(path);
    if (
      !file ||
      !safePath(path) ||
      (file.originalPath && !safePath(file.originalPath)) ||
      result.length >= 64 ||
      normalized.has(path.normalize("NFC"))
    )
      continue;
    const next = size(path) + 86;
    if (cost + next > 12_000) continue;
    cost += next;
    normalized.add(path.normalize("NFC"));
    result.push(path);
  }
  return result;
}
function clipText(s: string, jsonBudget: number) {
  let units = 0,
    raw = 0,
    quoted = 0;
  for (const c of s) {
    const r = byteLength(c),
      q = size(c) - 2;
    if (raw + r > 4000 || quoted + q > jsonBudget) break;
    raw += r;
    quoted += q;
    units += c.length;
  }
  return s.slice(0, units);
}
export function CommitHelp(
  props: Props & { commit: ReturnType<typeof useGitCommit> },
) {
  const live = useLive(props);
  const disabled =
    props.blocked || !props.snapshot || !props.commit.paths.length;
  return (
    <AssistantIcon
      owner={props.owner}
      intent="changes.commit-message"
      label={t(!props.blocked && props.snapshot?.files.length && !props.commit.paths.length
        ? "assistantErrors.checkFilesForCommitHelp"
        : "assistantErrors.commit")}
      disabled={disabled}
      prepare={async () => {
        const { snapshot, owner, commit } = props;
        if (
          !snapshot ||
          disabled ||
          !sameSnapshot(props, snapshot, owner) ||
          snapshot.operation !== "none" ||
          snapshot.files.some((f) => f.kind === "conflict")
        )
          throw changed();
        const selected = [...commit.paths],
          selection = JSON.stringify(selected),
          message = commit.message;
        const current = () => {
          const v = live.current;
          return v &&
            sameSnapshot(v, snapshot, owner) &&
            JSON.stringify(v.commit.paths) === selection
            ? v
            : null;
        };
        const paths = allowed(selected, snapshot);
        const values = paths.length
          ? await readRequest("readGitDiffBatch", {
              scope: owner,
              revision: snapshot.revision,
              paths,
            })
          : [];
        if (!current() || values.length !== paths.length) throw changed();
        const item: Commit = {
          kind: "git-commit",
          files: [],
          ...(paths.length < selected.length
            ? { omitted: selected.length - paths.length }
            : {}),
        };
        values.forEach((v, i) => {
          if (
            !sameScope(v.scope, owner) ||
            v.revision !== snapshot.revision ||
            v.path !== paths[i]
          )
            throw changed();
          const change = v.changes.kind;
          item.files.push(
            change === "text" || change === "patch"
              ? { path: v.path, change, text: "", truncated: true }
              : { path: v.path, change },
          );
        });
        let room = ASSISTANT_GIT_CONTEXT_BYTES - size(item);
        item.files.forEach((file, i) => {
          if (file.text === undefined) return;
          const raw = safeText(values[i].changes.text);
          file.text = clipText(raw, room);
          room -= size(file.text) - 2;
          if (file.text === raw && !values[i].changes.truncated)
            delete file.truncated;
        });
        return {
          title: t("assistantErrors.commitFiles"),
          text: "",
          suggestion: t("assistantErrors.commitPrompt"),
          gitContext: assistantGitContextSchema.parse(item),
          validateGitContext: validator(
            owner,
            snapshot,
            () => !live.current || live.current.visible === false || current(),
          ),
          applyDraft: (text: string) => {
            const v = current();
            if (
              !v ||
              v.commit.message !== message ||
              !text.trim() ||
              text.length > 10000 ||
              text.includes("\0")
            )
              return false;
            v.commit.setMessage(text);
            return true;
          },
        };
      }}
    />
  );
}
export function ConflictHelp(
  props: Props & {
    file: string;
    conflicts: GitConflictsState;
    view: () => EditorView | undefined;
  },
) {
  const live = useLive(props);
  const disabled =
    props.blocked ||
    !props.snapshot ||
    props.snapshot.operation === "unknown" ||
    (props.snapshot.operation === "none" &&
      !props.snapshot.files.some((f) => f.kind === "conflict")) ||
    props.conflicts.locked ||
    props.conflicts.stale;
  return (
    <AssistantIcon
      owner={props.owner}
      intent="changes.conflict"
      label={t("assistantErrors.conflictAction")}
      disabled={disabled}
      prepare={() => {
        const { owner, snapshot, conflicts, file } = props;
        if (
          !snapshot ||
          disabled ||
          !sameSnapshot(props, snapshot, owner) ||
          snapshot.operation === "unknown"
        )
          throw changed();
        const all = snapshot.files
          .filter((f) => f.kind === "conflict")
          .map((f) => f.path);
        const paths = allowed(
          all.includes(file)
            ? [file, ...all.filter((path) => path !== file)]
            : all,
          snapshot,
        );
        const item: Conflict = {
          kind: "git-conflict",
          operation: snapshot.operation,
          paths,
          ...(all.length > paths.length
            ? { omitted: all.length - paths.length }
            : {}),
        };
        const entry = conflicts.entry,
          doc = entry?.document,
          draft = entry?.draft;
        const focus =
          doc &&
          !entry.saved &&
          !conflicts.loading &&
          doc.path === file &&
          paths.includes(file) &&
          sameScope(doc.scope, owner) &&
          doc.revision === snapshot.revision
            ? doc
            : undefined;
        if (focus) item.focus = { path: file };
        const editor = props.view(),
          cursor = editor?.state.selection.main;
        const blocks =
          focus && supportedConflict(focus)
            ? (draft?.blocks.filter((b) => b.mapped) ?? [])
            : [];
        const pointed =
          blocks.length === 1
            ? blocks
            : cursor
              ? blocks.filter(
                  (b) =>
                    b.from <= cursor.from &&
                    cursor.to <= b.to &&
                    (cursor.from < b.to || b.from === b.to),
                )
              : [];
        let applyDraft: AssistantSource["applyDraft"];
        const block =
          pointed.length === 1 &&
          editor &&
          draft &&
          editor.state.doc.toString() === draft.text
            ? pointed[0]
            : undefined;
        const current = () => {
          const p = live.current;
          if (
            !p ||
            !sameSnapshot(p, snapshot, owner) ||
            p.conflicts.locked ||
            p.conflicts.stale
          )
            return null;
          if (
            focus &&
            (p.file !== file ||
              p.conflicts.entry?.saved ||
              p.conflicts.entry?.document.fingerprint !== focus.fingerprint ||
              p.conflicts.entry.document.path !== file ||
              (item.focus?.block &&
                p.conflicts.entry.draft?.text !== draft?.text))
          )
            return null;
          return p;
        };
        if (block && draft && focus && item.focus) {
          const rangeText = draft.text.slice(block.from, block.to);
          const sides = {
            base:
              focus.base.kind === "absent"
                ? null
                : safeText(block.source.base.text),
            current:
              focus.current.kind === "absent"
                ? null
                : safeText(block.source.current.text),
            incoming:
              focus.incoming.kind === "absent"
                ? null
                : safeText(block.source.incoming.text),
            result: safeText(rangeText),
          };
          // Never present a partial conflict block as an editable whole.
          if (
            size({ ...item, focus: { path: file, block: sides } }) <=
            ASSISTANT_GIT_CONTEXT_BYTES
          ) {
            item.focus.block = sides;
            // Masked inputs are for discussion only. Replacing a block when the
            // agent never saw its exact sides can erase the real secret.
            const exactSides =
              sides.result === rangeText &&
              (sides.base === null || sides.base === block.source.base.text) &&
              (sides.current === null ||
                sides.current === block.source.current.text) &&
              (sides.incoming === null ||
                sides.incoming === block.source.incoming.text);
            if (exactSides)
              applyDraft = (text) => {
                const p = current(),
                  ed = p?.view(),
                  now = p?.conflicts.entry?.draft,
                  b = now?.blocks.find((v) => v.id === block.id && v.mapped);
                if (
                  !p ||
                  !ed ||
                  !now ||
                  !b ||
                  ed.state.doc.toString() !== now.text ||
                  now.text.slice(b.from, b.to) !== rangeText ||
                  text.length > 65536 ||
                  text.includes("\0")
                )
                  return false;
                ed.dispatch({
                  changes: { from: b.from, to: b.to, insert: text },
                });
                return true;
              };
          }
        }
        if (!current()) throw changed();
        if (!assistantGitContextSchema.safeParse(item).success)
          throw unavailable();
        return {
          title: t("assistantErrors.gitConflicts"),
          text: "",
          suggestion: t("assistantErrors.gitConflictSummaryPrompt"),
          gitContext: item,
          validateGitContext: validator(
            owner,
            snapshot,
            () => !live.current || live.current.visible === false || current(),
          ),
          ...(applyDraft && { applyDraft }),
        };
      }}
    />
  );
}
