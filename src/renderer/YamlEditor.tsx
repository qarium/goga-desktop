import { useEffect, useRef } from "react";
import {
  Annotation,
  countColumn,
  Prec,
  StateEffect,
  type Extension,
  type ChangeSet,
  Compartment,
  EditorState,
  EditorSelection,
  StateField,
  type Text,
  Transaction,
  type Range,
} from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  standardKeymap,
  isolateHistory,
  history,
  historyKeymap,
  insertNewline,
  indentMore,
  transposeChars,
  deleteToLineEnd,
  deleteLineBoundaryForward,
} from "@codemirror/commands";
import {
  HighlightStyle,
  getIndentUnit,
  indentString,
  StreamLanguage,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { yaml } from "@codemirror/lang-yaml";
import { tags } from "@lezer/highlight";
import "./YamlEditor.css";

// Keep source bytes, but expose each CRLF as one editable line boundary.
// The CR is hidden, while cursor/deletion commands treat both bytes as atomic.
const hiddenCR = Decoration.replace({});
const atomicCRLF = Decoration.mark({});
function crlfRanges(doc: Text, ranges: readonly { from: number; to: number }[] = [{ from: 0, to: doc.length }]) {
  const hidden: Range<Decoration>[] = [], atomic: Range<Decoration>[] = [];
  for (const { from, to } of ranges) {
    const start = doc.lineAt(from);
    let pos = start.from;
    for (const line of doc.iterLines(start.number, doc.lineAt(to).number + 1)) {
      const end = pos + line.length;
      if (end > from && end <= to && end < doc.length && line.endsWith("\r")) {
        hidden.push(hiddenCR.range(end - 1, end));
        atomic.push(atomicCRLF.range(end - 1, end + 1));
      }
      pos = end + 1;
    }
  }
  return { hidden: Decoration.set(hidden), atomic: Decoration.set(atomic) };
}
const crlf = StateField.define({
  create: (state) => crlfRanges(state.doc),
  update: (ranges, transaction) =>
    transaction.docChanged ? crlfRanges(transaction.newDoc) : ranges,
  provide: (field) => [
    EditorView.decorations.from(field, (ranges) => ranges.hidden),
    EditorView.atomicRanges.of((view) => view.state.field(field).atomic),
  ],
});
// A preview never edits line boundaries. Keep the source and selection offsets
// exact, but only allocate decorations for lines CodeMirror actually displays.
function previewLineBreaks(view: EditorView) {
  const { doc, selection: { main } } = view.state;
  const ranges = [...view.visibleRanges];
  // CodeMirror also mounts the main selection’s endpoint lines off screen.
  // Include only their line ends, not the intervening (possibly huge) range.
  for (const pos of [main.anchor, main.head]) {
    const end = doc.lineAt(pos).to;
    if (end > 0 && end < doc.length && !ranges.some(r => r.from < end && end <= r.to))
      ranges.push({ from: end - 1, to: end });
  }
  return crlfRanges(doc, ranges.sort((a, b) => a.from - b.from));
}
const previewCrlf = ViewPlugin.define(view => ({
  ranges: previewLineBreaks(view),
  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || update.selectionSet)
      this.ranges = previewLineBreaks(update.view);
  },
}), {
  decorations: value => value.ranges.hidden,
  provide: plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.ranges.atomic ?? Decoration.none),
});
const crlfSelection = EditorState.transactionFilter.of((transaction) => {
  // Line-end commands (and programmatic selections) bypass atomicRanges.
  // Snap only endpoints inside CRLF back before the complete newline; never
  // rewrite text or turn an End command into movement to the following line.
  const selection = transaction.newSelection;
  const doc = transaction.newDoc;
  const boundary = (pos: number) =>
    pos > 0 && doc.sliceString(pos - 1, pos + 1) === "\r\n" ? pos - 1 : pos;
  let changed = false;
  const ranges = selection.ranges.map((range) => {
    const anchor = boundary(range.anchor),
      head = boundary(range.head);
    if (anchor === range.anchor && head === range.head) return range;
    changed = true;
    return EditorSelection.range(anchor, head);
  });
  return changed
    ? [
        transaction,
        {
          selection: EditorSelection.create(ranges, selection.mainIndex),
          sequential: true,
        },
      ]
    : transaction;
});

// CodeMirror's standard dedent treats CR as whitespace. Our document retains
// CRLF bytes, so only horizontal indentation may be changed (even on blank lines).
function dedentLines(view: EditorView) {
  const { state } = view;
  if (state.readOnly) return false;
  let lastLine = 0;
  const change = state.changeByRange((range) => {
    const changes = [];
    for (let pos = range.from; pos <= range.to;) {
      const line = state.doc.lineAt(pos);
      if (line.number > lastLine && (range.empty || range.to > line.from)) {
        const space = /^[ \t]*/.exec(line.text)![0];
        if (space) {
          const insert = indentString(
            state,
            Math.max(
              0,
              countColumn(space, state.tabSize) - getIndentUnit(state),
            ),
          );
          let keep = 0;
          while (
            keep < space.length &&
            keep < insert.length &&
            space[keep] === insert[keep]
          )
            keep++;
          changes.push({
            from: line.from + keep,
            to: line.from + space.length,
            insert: insert.slice(keep),
          });
        }
        lastLine = line.number;
      }
      pos = line.to + 1;
    }
    const mapped = state.changes(changes);
    return {
      changes,
      range: EditorSelection.range(
        mapped.mapPos(range.anchor, 1),
        mapped.mapPos(range.head, 1),
      ),
    };
  });
  view.dispatch(state.update(change, { userEvent: "delete.dedent" }));
  return true;
}

// CodeMirror's logical line end is after the retained CR. Deleting to that
// point would make deleteBy expand through the atomic LF as well. Keep the
// newline until a second deletion is requested from the visible line end.
function deleteToYamlLineEnd(view: EditorView) {
  const { state } = view;
  if (state.readOnly) return false;
  const change = state.changeByRange((range) => {
    let to = range.to;
    if (range.empty) {
      const line = state.doc.lineAt(range.head);
      const end =
        line.to < state.doc.length && line.text.endsWith("\r")
          ? line.to - 1
          : line.to;
      to = range.head < end ? end : Math.min(state.doc.length, line.to + 1);
    }
    return {
      changes: { from: range.from, to },
      range: EditorSelection.cursor(range.from),
    };
  });
  if (change.changes.empty) return false;
  view.dispatch(
    state.update(change, { scrollIntoView: true, userEvent: "delete.forward" }),
  );
  return true;
}

const externalValue = Annotation.define<boolean>();
const highlighting = HighlightStyle.define([
  { tag: tags.propertyName, class: "yaml-key" },
  { tag: [tags.string, tags.content], class: "yaml-string" },
  { tag: tags.comment, class: "yaml-comment" },
]);

// The editor retains CR bytes to preserve mixed line endings. The legacy
// tokenizer expects logical lines without terminators (its anchored regexes
// otherwise miss CRLF comments and continuations). Adapt only its input view;
// neither the document nor token offsets before the CR are changed.
const dockerfileLanguage = StreamLanguage.define({
  ...dockerFile,
  token(stream, state) {
    const original = stream.string;
    if (!original.endsWith("\r")) return dockerFile.token(stream, state);
    if (stream.pos === original.length - 1) {
      stream.skipToEnd();
      return null;
    }
    stream.string = original.slice(0, -1);
    try {
      return dockerFile.token(stream, state);
    } finally {
      stream.string = original;
    }
  },
});
const dockerfileHighlighting = HighlightStyle.define([
  { tag: tags.keyword, class: "dockerfile-keyword" },
  { tag: tags.string, class: "dockerfile-string" },
  { tag: tags.comment, class: "dockerfile-comment" },
  { tag: tags.number, class: "dockerfile-number" },
]);

// The official YAML grammar calls all plain values Literal. Decorate only
// complete scalar nodes, never keys, quoted strings or literal-block contents.
// This is presentation only; host YAML validation remains authoritative.
function scalarDecorations(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const tree = syntaxTree(view.state);
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({
      from,
      to,
      enter(node) {
        if (node.name !== "Literal" || node.node.parent?.name === "Key") return;
        const text = view.state.sliceDoc(node.from, node.to);
        const scalar = text.trim();
        const kind = /^(?:true|false|yes|no|on|off)$/i.test(scalar)
          ? "boolean"
          : /^[+-]?(?:0x[\da-f]+|0o[0-7]+|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|\.inf|\.nan)$/i.test(
                scalar,
              )
            ? "number"
            : null;
        if (kind)
          ranges.push(
            Decoration.mark({ class: `yaml-${kind}` }).range(
              node.from,
              node.to,
            ),
          );
      },
    });
  }
  return Decoration.set(ranges, true);
}
const scalars = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = scalarDecorations(view);
    }
    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.viewportChanged ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      )
        this.decorations = scalarDecorations(update.view);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

const theme = EditorView.theme(
  {
    "&": {
      color: "#d7e2f2",
      backgroundColor: "#0d1726",
      fontSize: "12px",
      height: "var(--settings-editor-height, auto)",
    },
    // Keep the canvas stable; override CodeMirror's default outer focus ring.
    "&.cm-focused": { outline: "none" },
    ".cm-scroller": {
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      lineHeight: "1.75",
      overflow: "auto",
      maxHeight: "var(--settings-editor-height, 460px)",
      // The scroller lives inside CodeMirror's shadow root. Match the
      // app's scrollbar thumb and let the editor background show through.
      scrollbarWidth: "thin",
      scrollbarColor: "#63758e transparent",
    },
    ".cm-content": {
      minHeight: "var(--settings-editor-min-height, 330px)",
      padding: "12px 0",
      caretColor: "#ffffff",
    },
    ".cm-line": { padding: "0 12px" },
    ".cm-gutters": {
      backgroundColor: "#0d1726",
      color: "#879ab3",
      borderRight: "1px solid #2d405a",
    },
    ".cm-lineNumbers .cm-gutterElement": { padding: "0 8px", minWidth: "32px" },
    ".cm-content ::selection, .cm-content::selection": {
      backgroundColor: "#34577c",
    },
    ".dockerfile-keyword": { color: "#8dc9ff" },
    ".dockerfile-string": { color: "#b8d99b" },
    ".dockerfile-comment": { color: "#879ab3", fontStyle: "italic" },
    ".dockerfile-number": { color: "#efb88c" },
    ".yaml-key": { color: "#8dc9ff" },
    ".yaml-string": { color: "#b8d99b" },
    ".yaml-number, .yaml-number .yaml-string": { color: "#efb88c" },
    ".yaml-boolean, .yaml-boolean .yaml-string": { color: "#c9aff5" },
    ".yaml-comment": { color: "#879ab3", fontStyle: "italic" },
  },
  { dark: true },
);

export interface YamlEditorMemory {
  state?: EditorState;
  scrollTop?: number;
  scrollLeft?: number;
}

export interface YamlEditorExternalChange {
  before: string;
  changes: ChangeSet;
}

export interface YamlEditorProps {
  value: string;
  onChange: (text: string) => void;
  /** Only file editors bind the platform save shortcut, not embedded snippets. */
  onSave?: () => void;
  readOnly?: boolean;
  largePreview?: boolean;
  /** Keep the Processes pane selection when a source is reread from disk. */
  preserveSelectionOnReload?: boolean;
  /** Synchronous local store admission; controlled value updates still pass. */
  canEdit?: () => boolean;
  plainText?: boolean;
  language?: "yaml" | "dockerfile";
  label?: string;
  /** Exact local transaction mapping, excluding controlled external replacement. */
  onUpdate?: (update: ViewUpdate) => void;
  onView?: (view: EditorView | null) => void;
  extensions?: Extension;
  /** In-memory owner storage; reconfiguration replaces obsolete callbacks. */
  memory?: YamlEditorMemory;
  /** Optional verified local replacement; default controlled updates are unchanged. */
  externalChange?: YamlEditorExternalChange;
  onExternalChangeRejected?: (actual: string) => void;
}

export function YamlEditor({
  value,
  onChange,
  onSave,
  readOnly = false,
  largePreview = false,
  preserveSelectionOnReload = false,
  canEdit,
  plainText = false,
  language = "yaml",
  label = "YAML",
  onUpdate,
  onView,
  extensions = [],
  memory,
  externalChange,
  onExternalChangeRejected,
}: YamlEditorProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const callback = useRef(onChange);
  const hooks = useRef({ onSave, onUpdate, onView, onExternalChangeRejected, canEdit });
  hooks.current = { onSave, onUpdate, onView, onExternalChangeRejected, canEdit };
  const initial = useRef({ value, readOnly });
  const extra = useRef(new Compartment());
  const editable = useRef(new Compartment());
  const lineBreaks = useRef(new Compartment());
  callback.current = onChange;

  useEffect(() => {
    // In Electron, style-mod uses constructable stylesheets for ShadowRoot.
    // This preserves the strict style-src 'self' policy without inline styles
    // or a hand-maintained copy of CodeMirror's base layout rules.
    const root =
      host.current!.shadowRoot ?? host.current!.attachShadow({ mode: "open" });
    const configured: Extension = [
      // An explicit LF separator retains literal CRs, including mixed CRLF/LF
      // input. Never serialize/format YAML or silently normalize its bytes.
      EditorState.lineSeparator.of("\n"),
      lineNumbers(),
      lineBreaks.current.of(largePreview ? previewCrlf : crlf),
      crlfSelection,
      ...(plainText
        ? []
        : language === "dockerfile"
          ? [dockerfileLanguage, syntaxHighlighting(dockerfileHighlighting)]
          : [yaml(), syntaxHighlighting(highlighting), scalars]),
      theme,
      extra.current.of(extensions),
      history(),
      Prec.highest(keymap.of([{
        key: "Mod-s",
        run(view) {
          const save = hooks.current.onSave;
          if (!save) return false;
          if (!view.state.readOnly) save();
          return true;
        },
      }])),
      keymap.of([
        { key: "Enter", run: insertNewline, shift: insertNewline },
        { key: "Tab", run: indentMore, shift: dedentLines },
        // Transposition is not part of this focused editor. The state-only
        // command cannot respect atomic CRLF boundaries; consume it rather
        // than allowing native contenteditable transposition as a fallback.
        { mac: "Ctrl-t", run: () => true },
        // Keep platform-standard editing only, not advanced line-moving,
        // copying, deletion or formatting commands that bypass atoms.
        ...standardKeymap
          .filter((binding) => binding.run !== transposeChars)
          .map((binding) =>
            binding.run === deleteToLineEnd ||
            binding.run === deleteLineBoundaryForward
              ? { ...binding, run: deleteToYamlLineEnd }
              : binding,
          ),
        ...historyKeymap,
      ]),
      EditorView.contentAttributes.of({
        "aria-label": label,
        spellcheck: "false",
      }),
      editable.current.of([
        EditorState.readOnly.of(initial.current.readOnly),
        EditorView.editable.of(!initial.current.readOnly),
      ]),
      EditorState.changeFilter.of(transaction =>
        !transaction.docChanged || transaction.annotation(externalValue) === true ||
        hooks.current.canEdit?.() !== false),
      EditorView.updateListener.of((update) => {
        if (
          update.docChanged &&
          !update.transactions.some((tr) => tr.annotation(externalValue))
        ) {
          hooks.current.onUpdate?.(update);
          callback.current(update.state.doc.toString());
        }
      }),
    ];
    const state =
      memory?.state?.update({ effects: StateEffect.reconfigure.of(configured) })
        .state ??
      EditorState.create({
        doc: initial.current.value,
        extensions: configured,
      });
    const editor = new EditorView({ parent: root, root, state });
    view.current = editor;
    editor.scrollDOM.scrollTop = memory?.scrollTop ?? 0;
    editor.scrollDOM.scrollLeft = memory?.scrollLeft ?? 0;
    hooks.current.onView?.(editor);
    return () => {
      if (memory) {
        memory.state = editor.state;
        memory.scrollTop = editor.scrollDOM.scrollTop;
        memory.scrollLeft = editor.scrollDOM.scrollLeft;
      }
      hooks.current.onView?.(null);
      editor.destroy();
      view.current = null;
    };
  }, []);

  useEffect(() => {
    view.current?.dispatch({ effects: lineBreaks.current.reconfigure(largePreview ? previewCrlf : crlf) });
  }, [largePreview]);

  useEffect(() => {
    const editor = view.current;
    if (editor && value !== editor.state.doc.toString()) {
      if (externalChange) {
        const actual = editor.state.doc.toString();
        if (
          externalChange.before !== actual ||
          externalChange.changes.length !== editor.state.doc.length ||
          externalChange.changes.apply(editor.state.doc).toString() !== value
        ) {
          // Never fall back to a destructive whole-document replacement on a
          // stale precise edit. The caller retains the actual text and reports it.
          hooks.current.onExternalChangeRejected?.(actual);
          return;
        }
        editor.dispatch({
          changes: externalChange.changes,
          userEvent: "input.conflict",
          annotations: [externalValue.of(true), isolateHistory.of("full")],
        });
        return;
      }
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: value },
        selection: preserveSelectionOnReload
          ? EditorSelection.create(editor.state.selection.ranges.map(({anchor, head}) =>
              EditorSelection.range(Math.min(anchor, value.length), Math.min(head, value.length))),
              editor.state.selection.mainIndex)
          : undefined,
        annotations: [
          externalValue.of(true),
          Transaction.addToHistory.of(false),
        ],
      });
    }
  }, [value, externalChange, preserveSelectionOnReload]);

  useEffect(() => {
    view.current?.dispatch({
      effects: editable.current.reconfigure([
        EditorState.readOnly.of(readOnly),
        EditorView.editable.of(!readOnly),
      ]),
    });
  }, [readOnly]);

  useEffect(() => {
    view.current?.dispatch({ effects: extra.current.reconfigure(extensions) });
  }, [extensions]);

  return <div ref={host} className="yaml-code-editor" />;
}
