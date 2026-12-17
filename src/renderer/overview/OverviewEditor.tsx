import {
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { ChangeSet, Prec, type Text } from "@codemirror/state";
import { overviewSearch, openOverviewSearch } from "./editor-search";
import { EditorView, keymap } from "@codemirror/view";
import {
  language,
  syntaxHighlighting,
  type LanguageSupport,
} from "@codemirror/language";
import { YamlEditor, type YamlEditorMemory } from "../YamlEditor";
import {
  loadOverviewLanguage,
  overviewHighlightStyle,
  resolveOverviewLanguage,
  resolveNavigationLanguage,
} from "./languages";

import { sourceTheme } from "./source-token-theme";
import { changeGutter, updateChangeGutter } from "./change-gutter";
import { ChangePopup } from "./ChangePopup";
import { applyLineHunk, type LineHunk } from "../../shared/line-changes";
import { t } from "../../shared/i18n";
import { preparationErrorMessage } from "../preparation-error";
import { createNavigation } from "./navigation/extension";
import type { NavigationPresentation } from "./navigation/types";

// Apply exactly the displayed rows to CodeMirror. A full-buffer reload would
// move the caret and map unrelated draft edits out of the undo history.
function rollbackEdit(doc: Text, base: string, hunk: LineHunk) {
  const before = doc.toString();
  const after = applyLineHunk(base, before, hunk, "rollback");
  const offset = (row: number) => row < doc.lines ? doc.line(row + 1).from : doc.length;
  // Appending to an unterminated last line also inserted its line break.
  const from = Math.min(offset(hunk.b), after.length);
  const to = offset(hunk.b + hunk.now.length);
  const insert = after.slice(from, after.length - (doc.length - to));
  const changes = ChangeSet.of({ from, to, insert }, doc.length, "\n");
  return { before, after, changes, restore: changes.invert(doc) };
}

export interface OverviewEditorCommands {
  readAssistantState: () => import("@codemirror/state").EditorState | undefined;
  find: () => void;
  replace: () => void;
  goToDefinition: () => void;
  goBack: () => void;
}

export interface OverviewEditorProps {
  projectNavigation?: import("./navigation/project").ProjectNavigation;
  path: string;
  value: string;
  lineBase?: string | null;
  hunkActions?: {
    dirty: boolean;
    disabledReason?: string;
    apply(index: number, message?: string): Promise<void>;
    attach?(index: number, hunk: LineHunk): Promise<boolean>;
  };
  onChange: (value: string) => void;
  onSave?: () => void;
  readOnly?: boolean;
  largePreview?: boolean;
  canEdit?: () => boolean;
  active?: boolean;
  onNavigationChange?: (state: NavigationPresentation) => void;
  /** Must belong to this file and context, just like the supplied source text. */
  memory?: YamlEditorMemory;
  /** Commands belong to this mounted file; stale handles become inert on cleanup. */
  commands?: Ref<OverviewEditorCommands>;
}

export function OverviewEditor(props: OverviewEditorProps) {
  const owner = useRef({ memory: props.memory, version: 0 });
  if (owner.current.memory !== props.memory) {
    owner.current = {
      memory: props.memory,
      version: owner.current.version + 1,
    };
  }
  // A loaded file or clean reload replaces its memory owner even at the same
  // path. Remount so the editor's lifetime saves state to that owner, not the
  // former loading placeholder. Ordinary edits/dirty refresh retain the owner.
  return (
    <OverviewFileEditor
      key={`${props.path}:${owner.current.version}`}
      {...props}
    />
  );
}

function OverviewFileEditor({
  path,
  value,
  lineBase = null,
  hunkActions,
  onChange,
  onSave,
  readOnly,
  largePreview = false,
  canEdit,
  memory,
  commands,
  active = true,
  onNavigationChange,
  projectNavigation,
}: OverviewEditorProps) {
  const description = largePreview ? null : resolveOverviewLanguage(path);
  const builtin =
    description?.name === "YAML"
      ? "yaml"
      : description?.name === "Dockerfile"
        ? "dockerfile"
        : undefined;
  const [support, setSupport] = useState<LanguageSupport | null>(null);
  const view = useRef<EditorView | null>(null);
  const save = useRef(onSave);
  save.current = onSave;
  const report = useRef(onNavigationChange);
  report.current = onNavigationChange;
  const project = useRef(projectNavigation);
  project.current = projectNavigation;
  const languageId = largePreview ? null : resolveNavigationLanguage(path);
  const [navigation] = useState(() =>
    createNavigation({
      languageId, path, project: () => project.current,
      ready: false,
      active,
      onReport: (presentation) => report.current?.(presentation),
    }),
  );
  useImperativeHandle(
    commands,
    () => ({
      readAssistantState(){return view.current?.state;},
      find() {
        if (view.current) openOverviewSearch(view.current);
      },
      goToDefinition() {
        if (view.current) navigation.go(view.current);
      },
      goBack() {
        if (view.current) navigation.back(view.current);
      },
      replace() {
        const current = view.current;
        if (current && !current.state.readOnly)
          openOverviewSearch(current, true);
      },
    }),
    [navigation],
  );

  useEffect(() => {
    // Keep the existing YAML scalar colors and Dockerfile CRLF adaptation.
    if (builtin || !description) return;
    let current = true;
    loadOverviewLanguage(path).then(
      (loaded) => {
        if (current) setSupport(loaded);
      },
      () => {
        if (current) setSupport(null);
      },
    );
    return () => {
      current = false;
    };
  }, [path, builtin, description]);

  useEffect(() => {
    const current = view.current;
    if (current)
      navigation.configure(current, {
        languageId,
        active,
        // The language extension must already be installed in this live view.
        ready: !!support && current.state.facet(language) === support.language,
      });
  }, [navigation, languageId, support, active]);

  const [popup, setPopup] = useState<{
    base: string | null; text: string; hunks: LineHunk[]; index: number; error?: string;
  }>();
  const [notice, setNotice] = useState<{restore?: ChangeSet; after: string}>();
  const [rollback, setRollback] = useState<ReturnType<typeof rollbackEdit>>();
  useEffect(() => {
    if (!notice) return;
    if (!active || value !== notice.after) { setNotice(undefined); return; }
    const timer = setTimeout(() => setNotice(undefined), 6500);
    return () => clearTimeout(timer);
  }, [notice, value, active]);
  const flight = useRef(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    if (rollback && (!pending || value === rollback.after)) setRollback(undefined);
  }, [pending, rollback, value]);
  const interactive = !!hunkActions && active;
  useEffect(() => {
    setPopup(undefined);
    if (!view.current || largePreview) return;
    return updateChangeGutter(view.current, lineBase, value, interactive ? (hunks, index) => {
      if (flight.current) return;
      setNotice(undefined);
      setPopup(prev => prev?.index === index ? undefined : {base: lineBase, text: value, hunks, index});
    } : undefined);
  }, [lineBase, value, largePreview, interactive]);

  async function perform(action: () => Promise<boolean | void>) {
    if (flight.current || !popup || view.current?.state.doc.toString() !== popup.text) return;
    flight.current = true;
    setPending(true);
    try {
      if (await action() !== false) setPopup(undefined);
    } catch (error) {
      setPopup(prev => prev === popup ? {...prev, error: preparationErrorMessage(error)} : prev);
    } finally {
      flight.current = false;
      setPending(false);
    }
  }

  function apply(message?: string) {
    if (!popup || lineBase === null || !hunkActions) return;
    void perform(async () => {
      const edit = message === undefined
        ? rollbackEdit(view.current!.state.doc, lineBase, popup.hunks[popup.index])
        : undefined;
      if (edit) setRollback(edit);
      await hunkActions.apply(popup.index, message);
      setNotice(edit ? {after: edit.after, restore: edit.restore} : {after: value});
    });
  }

  const extensions = useMemo(
    () => [
      navigation.extensions,
      largePreview ? [] : changeGutter,
      (!largePreview && support) || [],
      syntaxHighlighting(overviewHighlightStyle),
      Prec.highest(sourceTheme),
      overviewSearch,
      Prec.highest(
        keymap.of([
          {
            key: "Mod-s",
            run(view) {
              if (!view.state.readOnly) save.current?.();
              return true;
            },
          },
        ]),
      ),
    ],
    [navigation, support, largePreview],
  );

  return (
    <div className="ov-source-editor">
      <YamlEditor
        onView={(current) => {
          view.current = current;
          if (current) project.current?.attach(path, current);
        }}
        value={value}
        externalChange={rollback?.after === value ? rollback : undefined}
        onChange={onChange}
        canEdit={canEdit}
        readOnly={readOnly}
        largePreview={largePreview}
        memory={memory}
        plainText={!builtin}
        language={builtin}
        label={path}
        extensions={extensions}
      />
      {notice && active && notice.after === value && (
        <div className="ov-hunk-notice" role="status">
          {t(!notice.restore ? "gitHost.hunkCommitted" : "gitHost.hunkRolledBack")}
          {notice.restore && (
            <button type="button" disabled={readOnly} onClick={() => {
              const editor = view.current;
              if (!editor || editor.state.doc.toString() !== notice.after || editor.state.readOnly ||
                  canEdit?.() === false) return;
              editor.dispatch({ changes: notice.restore });
              setNotice(undefined);
            }}>{t("overview.hunkUndoDraft")}</button>
          )}
        </div>
      )}
      {active && hunkActions && view.current && popup && lineBase === popup.base && value === popup.text && (
        <ChangePopup
          view={view.current}
          hunk={popup.hunks[popup.index]}
          index={popup.index}
          count={popup.hunks.length}
          dirty={hunkActions.dirty}
          busy={pending || !!readOnly}
          disabledReason={hunkActions.disabledReason}
          error={popup.error}
          onClose={() => setPopup(undefined)}
          onSelect={index => setPopup({...popup, index, error: undefined})}
          onCommit={apply}
          onRollback={() => apply()}
          onAttach={hunkActions.attach && (() => void perform(() =>
            hunkActions.attach!(popup.index, popup.hunks[popup.index])))}
        />
      )}
    </div>
  );
}
