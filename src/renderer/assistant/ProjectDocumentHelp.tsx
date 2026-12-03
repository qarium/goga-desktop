import { useEffect, useLayoutEffect, useRef } from "react";
import type { EditorView } from "@codemirror/view";
import { t } from "../../shared/i18n";
import {
  applyMaskedProfileFlag,
  canOfferMaskedProfileFlag,
} from "./profile-draft-flag";
import { sanitizedReviewText } from "./draft-review-text";
import { type ScopeRef } from "../../shared/context";
import type { DocumentSource, SettingsDocuments } from "../settings-documents";
import { readRequest } from "../read-request";
import { AssistantIcon, useAssistant } from "./AssistantContext";
import {
  captureRanges,
  isAssistantDocumentPath,
  maskDocument,
  safeDocumentBody,
  type Excerpt,
} from "./document-context";
import { profileShape } from "../../shared/assistant-profile-evidence";
import { isProjectWorkflowName } from "../../shared/project-documents";
import {
  cleanEvidence,
  PIPELINE_PATH_KIND,
  type CaptureOptions,
  type AssistantSource,
} from "./compose";

import {
  draftDigest,
  registerDraftEditor,
  rebindDraft,
  type DraftReviewSnapshot,
} from "./draft-rebind";
import type { AssistantDraftRef } from "../../shared/assistant";
export type ProjectSource = Extract<DocumentSource, { scope: "project" }>;
const failure = () => Error(t("assistantPlaces.scopeError"));
export async function profileConsumers(
  scope: ScopeRef,
  store: SettingsDocuments,
  source: ProjectSource,
  text: string,
  question: string,
  current = () => true,
): Promise<Excerpt[]> {
  const check = () => {
    if (!current()) throw failure();
  };
  check();
  const catalog = await readRequest("listProjectWorkflows", scope);
  check();
  const profile = source.target.kind === "profile" ? source.target.name : "";
  const needles = [
    ...new Set([
      ...profileShape(text).keys.map((x) => x.path.split(".").at(-1)!),
      ...(question.toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? []),
    ]),
  ].slice(0, 70);
  const names = [
    ...new Set([
      ...store.workflowState(scope).drafts,
      ...catalog
        .filter(
          (f) => f.editable && f.path === ".goga/workflows/" + f.name + ".yml",
        )
        .map((f) => f.name),
    ]),
  ].filter(isProjectWorkflowName);
  const hits: { score: number; entry: Excerpt }[] = [];
  for (const name of names.slice(0, 16)) {
    check();
    const target = { kind: "workflow" as const, name },
      draft = store.get({ ...source, target });
    const path = ".goga/workflows/" + name + ".yml";
    let body: string;
    try {
      if (draft.document) body = draft.text;
      else {
        const disk = await readRequest("readProjectDocument", scope, target);
        check();
        if (disk.relativePath !== path || !disk.exists) continue;
        body = disk.text;
      }
    } catch {
      check();
      continue;
    }
    const lines = maskDocument(body.slice(0, 65536)).split(/\r?\n/);
    const matches = lines.flatMap((line, i) => {
      // Transmit template expressions rather than copying adjacent authored values.
      const expr = (
        line.match(/\{\{.{1,300}?\}\}|\{%.{1,300}?%\}/g) ?? []
      ).join(" ");
      const selector = line.match(
        /^\s*profile\s*:\s*["']?([\w.-]{1,90})["']?\s*(?:#.*)?$/,
      );
      const quote = expr || (selector ? "profile: " + selector[1] : "");
      if (
        !quote ||
        quote.includes("[redacted]") ||
        !safeDocumentBody(quote) ||
        cleanEvidence(quote) !== quote
      )
        return [];
      const score =
        1 +
        (selector?.[1] === profile ? 12 : 0) +
        needles.filter((n) => quote.toLowerCase().includes(n.toLowerCase()))
          .length *
          3 +
        (/\bmacro\b|\bif\b/.test(quote) ? 1 : 0);
      return [{ i, quote, score }];
    });
    const ranked = [...matches].sort((a, b) => b.score - a.score).slice(0, 4);
    // Include definitions and the first uses of their parameters for selected
    // macro calls. A declaration is evidence, never a synthetic required key.
    for (const called of [...ranked]) {
      for (const def of matches.filter((x) => /\bmacro\b/.test(x.quote))) {
        const m = def.quote.match(/\bmacro\s+([\w]+)\s*\(\s*([\w]+)/);
        if (!m || !called.quote.includes(m[1] + "(")) continue;
        for (const v of [
          def,
          ...matches
            .filter((x) => x.i > def.i && x.quote.includes(m[2]))
            .slice(0, 2),
        ]) {
          if (!ranked.includes(v)) ranked.push(v);
        }
      }
    }
    const provenance =
      draft.memoryOnly || (draft.document && draft.text !== draft.document.text)
        ? "draft"
        : "saved";
    for (const item of ranked)
      hits.push({
        score: item.score,
        entry: {
          title: path + ":" + (item.i + 1),
          text: "[" + provenance + "] " + item.quote,
          kind: "source",
        },
      });
  }
  check();
  return [
    {
      title: t("assistantPlaces.workflowRefs"),
      text: t("assistantPlaces.partial"),
      kind: "scope",
    },
    ...hits
      .sort((a, b) => b.score - a.score)
      .slice(0, 14)
      .map((x) => x.entry),
  ];
}
export function DocumentHelp({
  source,
  path,
  store,
  editor,
  auto,
  ready,
}: {
  source: ProjectSource;
  path: string;
  store: SettingsDocuments;
  editor: () => EditorView | null;
  auto?: () => void;
  ready: boolean;
}) {
  const owner = source.context ?? source.projectId,
    assistant = useAssistant();
  const blockedByOverview = () =>
    assistant.overviewDirty?.(owner, path) === true;
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const props = useRef({ source, path, store, editor, ready });
  props.current = { source, path, store, editor, ready };
  const openIdentity = store.editorIdentity(source);
  useLayoutEffect(() => {
    if (!ready) return;
    const inspect = (ref: AssistantDraftRef, exactVersion = true) => {
      const p = props.current,
        entry = store.get(p.source);
      if (
        !live.current ||
        !p.ready ||
        !p.editor() ||
        store !== p.store ||
        store.editorIdentity(p.source) !== openIdentity ||
        p.path !== ref.path ||
        p.source.target.kind !== ref.kind ||
        !entry.document ||
        entry.busy ||
        entry.preparing ||
        entry.saving ||
        entry.renaming ||
        entry.deleting ||
        entry.deletion ||
        !isAssistantDocumentPath(p.path) ||
        (exactVersion && blockedByOverview()) ||
        (exactVersion &&
          (entry.document.version !== ref.version || entry.text.length > 16000))
      )
        return;
      return entry;
    };
    return registerDraftEditor(owner, source.target.kind, path, {
      check: (ref) => !!inspect(ref),
      review: async (ref, mounted) => {
        const first = inspect(ref, false);
        if (!first?.document || !mounted()) return null;
        const stable = () => {
          const now = inspect(ref, false);
          return (
            mounted() &&
            !!now &&
            now.document === first.document &&
            now.text === first.text
          );
        };
        const editorText = sanitizedReviewText(ref, first.text);
        let disk;
        try {
          disk = await readRequest("readProjectDocument", owner, source.target);
        } catch {
          return stable()
            ? { editor: editorText, diskUnavailable: true }
            : null;
        }
        if (!stable() || disk.relativePath !== ref.path) return null;
        const diskChanged =
          disk.version !== ref.version ||
          first.document.version !== ref.version ||
          disk.exists !== first.document.exists;
        const review: DraftReviewSnapshot = {
          editor: editorText,
          ...(diskChanged ? { diskChanged: true } : {}),
          ...(disk.version === first.document.version
            ? {}
            : disk.exists
              ? { disk: sanitizedReviewText(ref, disk.text) }
              : { diskMissing: true }),
        };
        const safe = (s: string) =>
          typeof s === "string" &&
          s.length <= 16000 &&
          !s.includes("[redacted]") &&
          !s.includes("\0") &&
          safeDocumentBody(s) &&
          sanitizedReviewText(ref, s) === s;
        if (
          !diskChanged &&
          ref.kind !== "profile" &&
          !ref.mode &&
          !!inspect(ref) &&
          safe(first.text) &&
          editorText === first.text
        ) {
          review.prepareMerge = async (base, proposal) => {
            if (
              !safe(base) ||
              !safe(proposal) ||
              !stable() ||
              (await draftDigest(base)) !== ref.digest ||
              !stable()
            )
              return null;
            // Only this bound editor can establish the current compare-and-swap base.
            const digest = await draftDigest(first.text);
            if (!stable()) return null;
            let used = false;
            return async (value) => {
              if (used || !stable() || !safe(value)) return false;
              used = true;
              return rebindDraft(owner, { ...ref, digest }, value);
            };
          };
        }
        return review;
      },
      focus: (ref, line) => {
        const draft = inspect(ref, false),
          view = props.current.editor();
        if (
          !draft ||
          !view ||
          !view.dom.isConnected ||
          view.dom.closest("[hidden],[inert]")
        )
          return false;
        const index = Math.max(
          1,
          Math.min(view.state.doc.lines, Math.trunc(line) || 1),
        );
        view.dispatch({
          selection: { anchor: view.state.doc.line(index).from },
          scrollIntoView: true,
        });
        view.focus();
        return true;
      },
      patch: async (ref, patch, mounted) => {
        if (
          ref.kind !== "profile" ||
          ref.mode !== "profile-add" ||
          source.target.kind !== "profile"
        )
          return false;
        const first = inspect(ref);
        if (!first?.document || !mounted()) return false;
        const current = () => {
          const now = inspect(ref);
          return (
            mounted() &&
            !!now &&
            now.document === first.document &&
            now.text === first.text
          );
        };
        if ((await draftDigest(first.text)) !== ref.digest || !current())
          return false;
        const next = applyMaskedProfileFlag(first.text, patch);
        if (next === null) return false;
        const disk = await readRequest(
          "readProjectDocument",
          owner,
          source.target,
        );
        if (
          !current() ||
          disk.relativePath !== ref.path ||
          disk.version !== ref.version ||
          disk.exists !== first.document.exists
        )
          return false;
        store.edit(source, next);
        return true;
      },
      apply: async (ref, replacement, mounted) => {
        if (ref.mode === "profile-add") return false;
        const first = inspect(ref);
        if (!first || !mounted()) return false;
        const current = () => {
          const now = inspect(ref);
          return (
            !!now &&
            mounted() &&
            now.document === first.document &&
            now.text === first.text
          );
        };
        const raw = first.text;
        if (
          (source.target.kind === "profile" && raw.trim()) ||
          !safeDocumentBody(raw) ||
          maskDocument(raw) !== raw ||
          cleanEvidence(raw) !== raw ||
          (await draftDigest(raw)) !== ref.digest ||
          !current()
        )
          return false;
        const disk = await readRequest(
          "readProjectDocument",
          owner,
          source.target,
        );
        if (
          !current() ||
          disk.exists !== first.document!.exists ||
          disk.version !== ref.version ||
          disk.relativePath !== ref.path
        )
          return false;
        store.edit(source, replacement);
        return true;
      },
    });
  }, [
    JSON.stringify(owner),
    source.target.kind,
    path,
    store,
    openIdentity,
    ready,
  ]);
  const make: CaptureOptions["prepare"] = async ({ hasFragments, stockContext }) => {
    const view = editor(),
      first = store.get(source);
    const identity = store.editorIdentity(source);
    if (
      !ready ||
      !live.current ||
      !view ||
      !first.document ||
      first.busy ||
      !isAssistantDocumentPath(path)
    )
      throw failure();
    const selection = view.state.selection.ranges.some((r) => !r.empty);
    const raw = first.text;
    const nativeSource = source.target.kind === "pipeline"
      ? { kind: "pipeline-file" as const, path } : { kind: "workspace-file" as const, path };
    if (stockContext && !selection)
      return { title: path, text: "", kind: source.target.kind, intent: "project.document", nativeSource };
    if (!selection && source.target.kind === "pipeline" && raw.length > 16_000) {
      // A locator is not an editor snapshot, a draft reference or write authority.
      return { title: path, text: path, kind: PIPELINE_PATH_KIND, intent: "project.document", nativeSource };
    }
    if (selection || hasFragments) {
      return {
        intent: "editor.fragments",
        title: path,
        text: "",
        ...(nativeSource && { nativeSource }),
        ...(selection && { shareFragments: true as const }),
        ...(source.target.kind !== "pipeline" && { suggestion: t("assistantPlaces.fileHint") }),
        fragments: captureRanges(path, view.state),
      };
    }
    if (raw.length > 16_000) throw Error(t("assistantPlaces.selectRange"));
    const current = () => {
      const now = store.get(source);
      return (
        live.current &&
        store.editorIdentity(source) === identity &&
        now.document === first.document &&
        !now.busy &&
        now.text === raw
      );
    };
    const body =
      source.target.kind === "profile" && raw.trim()
        ? JSON.stringify(profileShape(raw))
        : maskDocument(raw);
    const result: AssistantSource = {
      title: path,
      text: body,
      kind: source.target.kind,
      ...(nativeSource && { nativeSource }),
      intent:
        first.memoryOnly || !first.document.exists
          ? "project.document.create"
          : "project.document",
      ...(source.target.kind !== "pipeline" && { suggestion: t("assistantPlaces.docHint") }),
    };
    if (
      source.target.kind === "profile" &&
      canOfferMaskedProfileFlag(raw) &&
      /^(?:missing|[a-f0-9]{64})$/.test(first.document.version)
    ) {
      const digest = await draftDigest(raw);
      if (!current()) throw failure();
      result.draftRef = {
        kind: "profile",
        path,
        version: first.document.version,
        digest,
        mode: "profile-add",
      };
    }
    if (
      safeDocumentBody(raw) &&
      result.text === raw &&
      cleanEvidence(raw) === raw
    ) {
      const version = first.document.version;
      if (/^(?:missing|[a-f0-9]{64})$/.test(version)) {
        const digest = await draftDigest(raw);
        if (!current()) throw failure();
        result.draftRef = { kind: source.target.kind, path, version, digest };
      }
      let used = false;
      result.applyDraft = async (replacement) => {
        if (
          used ||
          blockedByOverview() ||
          !current() ||
          typeof replacement !== "string" ||
          replacement.length > 65_536 ||
          replacement.includes("\0")
        )
          return false;
        const disk = await readRequest(
          "readProjectDocument",
          owner,
          source.target,
        );
        if (
          !current() ||
          blockedByOverview() ||
          used ||
          disk.exists !== first.document!.exists ||
          disk.version !== first.document!.version ||
          disk.relativePath !== path
        )
          return false;
        used = true;
        store.edit(source, replacement);
        return true;
      };
    }
    if (source.target.kind === "profile")
      result.lookup = async (question) => {
        if (!current()) throw failure();
        const sources = await profileConsumers(
          owner,
          store,
          source,
          raw,
          question,
          current,
        );
        if (!current()) throw failure();
        return sources;
      };
    return result;
  };
  const options: CaptureOptions = {
    owner,
    pipelineHint: source.target.kind === "pipeline" ? { filename: `${source.target.name}.yml` } : undefined,
    intent: "project.document",
    label: t("assistantPlaces.document"),
    disabled: !ready,
    prepare: make,
  };
  const initiated = useRef(false);
  useEffect(() => {
    if (!auto) {
      initiated.current = false;
      return;
    }
    if (!ready || !editor() || initiated.current) return;
    initiated.current = true;
    auto();
    void assistant.capture(options);
  });
  return <AssistantIcon {...options} />;
}
