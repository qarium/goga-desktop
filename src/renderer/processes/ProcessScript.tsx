import {
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  type Language,
} from "@codemirror/language";
import { Prec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { highlightTree, tags } from "@lezer/highlight";
import {
  overviewHighlightStyle,
  resolveOverviewLanguage,
} from "../overview/languages";
import { sourceTheme, sourceTokenStyles } from "../overview/source-token-theme";
import { YamlEditor } from "../YamlEditor";
import "./ProcessScript.css";

const shellLanguage = StreamLanguage.define(shell);
const style = HighlightStyle.define([
  ...overviewHighlightStyle.specs,
  { tag: tags.standard(tags.variableName), class: "overview-function" },
]);
const interpreterFiles: Record<string, string> = {
  python: "script.py",
  node: "script.js",
  nodejs: "script.js",
  ruby: "script.rb",
  perl: "script.pl",
  php: "script.php",
  lua: "script.lua",
};

// A shebang is only a local hint for coloring. Never execute it or infer a
// language from the prose/code inside the field.
function scriptMode(text: string) {
  if (!text.startsWith("#!")) return "shell";
  const firstLine = text.slice(2).split(/\r?\n/, 1)[0].trim().split(/\s+/);
  let program = firstLine[0]?.split("/").at(-1);
  if (program === "env")
    program = firstLine
      .slice(1)
      .find((arg) => !arg.startsWith("-") && !arg.includes("="))
      ?.split("/")
      .at(-1);
  if (!program) return null;
  if (/^(?:sh|bash|zsh|dash|ksh)$/.test(program)) return "shell";
  const name = program.replace(/[0-9][\d.]*$/, "");
  return Object.hasOwn(interpreterFiles, name)
    ? resolveOverviewLanguage(interpreterFiles[name])
    : null;
}
function useScriptLanguage(value: string): Language | null {
  const mode = scriptMode(value);
  const [loaded, setLoaded] = useState<{
    mode: typeof mode;
    language: Language;
  } | null>(null);
  useEffect(() => {
    if (!mode || mode === "shell" || mode.support) return;
    let active = true;
    mode.load().then(
      (support) => {
        if (active) setLoaded({ mode, language: support.language });
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [mode]);
  return mode === "shell"
    ? shellLanguage
    : (mode?.support?.language ??
        (loaded && loaded.mode === mode ? loaded.language : null));
}

export function ProcessScriptPreview({ value }: { value: string }) {
  const lang = useScriptLanguage(value);
  const runs = useMemo(() => {
    if (!lang) return value;
    const parts: ReactNode[] = [];
    let pos = 0;
    highlightTree(lang.parser.parse(value), style, (from, to, classes) => {
      if (from > pos) parts.push(value.slice(pos, from));
      const names = classes.split(" ") as (keyof typeof sourceTokenStyles)[];
      const tokenStyle: CSSProperties = Object.assign(
        {},
        ...names.map((name) => sourceTokenStyles[name]),
      );
      parts.push(
        <span key={from} style={tokenStyle} className={classes}>
          {value.slice(from, to)}
        </span>,
      );
      pos = to;
    });
    if (pos < value.length) parts.push(value.slice(pos));
    return parts;
  }, [value, lang]);
  return (
    <pre className="ps-script-preview">
      <code>{runs}</code>
    </pre>
  );
}

export function ProcessScriptEditor({
  value,
  label,
  onChange,
}: {
  value: string;
  label: string;
  onChange: (s: string) => void;
}) {
  const language = useScriptLanguage(value);
  const extensions = useMemo(
    () => [
      language ?? [],
      syntaxHighlighting(style),
      Prec.highest(sourceTheme),
      EditorView.lineWrapping,
    ],
    [language],
  );
  return (
    <div className="ps-script-editor">
      <YamlEditor
        plainText
        value={value}
        label={label}
        onChange={onChange}
        extensions={extensions}
      />
    </div>
  );
}
