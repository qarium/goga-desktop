// The file viewer and static code excerpts use the same semantic colors. Excerpts
// live outside CodeMirror's shadow root and don't need a second editor instance.
import { EditorView } from "@codemirror/view";
const keyword = { color: "#c9aff5" };
const string = { color: "#b8d99b" };
const type = { color: "#efcf97" };
const functionName = { color: "#8dc9ff" };
export const sourceTokenStyles = {
  "overview-comment": { color: "#879ab3", fontStyle: "italic" },
  "overview-keyword": keyword,
  "overview-atom": keyword,
  "overview-string": string,
  "overview-regexp": string,
  "overview-number": { color: "#efb88c" },
  "overview-type": type,
  "overview-variable": { color: "#d7e2f2" },
  "overview-property": functionName,
  "overview-tag": functionName,
  "overview-function": functionName,
  "overview-punctuation": { color: "#adbed3" },
  "overview-meta": type,
  "overview-heading": { color: "#8dc9ff", fontWeight: "bold" },
  "overview-emphasis": { fontStyle: "italic" },
  "overview-strong": { fontWeight: "bold" },
  "overview-link": { color: "#8dc9ff", textDecoration: "underline" },
  "overview-invalid": { color: "#ff9d9d" },
} as const;
export const sourceTheme = EditorView.theme({
  ...Object.fromEntries(
    Object.entries(sourceTokenStyles).map(([name, style]) => [
      "." + name,
      style,
    ]),
  ),
});
