import type { ChangeDesc, StateEffect } from "@codemirror/state";
import { foldedRanges, unfoldEffect } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import type { DesktopAPI } from "../../../shared/bridge";
import type { ScopeRef } from "../../../shared/context";
import type {
  NavDocument,
  NavLocation,
  NavPoint,
  NavResult,
} from "../../../shared/overview-navigation";
import { t as msg } from "../../../shared/i18n";
import { resolveNavigationLanguage } from "../languages";
import type { OverviewStore } from "../store";
import type { NavigationOrigin } from "./state";

type Start = Awaited<ReturnType<DesktopAPI["startOverviewNavigation"]>>;
type Session = {
  lease: string;
  scope: ScopeRef;
  launched?: boolean;
  starting?: Promise<Start>;
};
type Entry = NavigationOrigin & {
  path: string;
  // Do not retain CodeMirror document/undo state after a tab is closed.
  memory: WeakRef<object>;
  diskVersion?: string;
};
type Callbacks = {
  fallback: (notice: string) => void;
  choose: (
    targets: NavLocation[],
    select: (target: NavLocation) => void,
  ) => void;
  message: (text: string) => void;
};

function position(text: string, point: NavPoint): number | null {
  if (
    !Number.isSafeInteger(point.line) ||
    !Number.isSafeInteger(point.character) ||
    point.line < 0 ||
    point.character < 0
  )
    return null;
  let from = 0;
  for (let i = 0; i < point.line; i++) {
    const end = text.indexOf("\n", from);
    if (end < 0) return null;
    from = end + 1;
  }
  const lf = text.indexOf("\n", from);
  const end = lf < 0 ? text.length : lf - (text[lf - 1] === "\r" ? 1 : 0);
  return from + point.character <= end ? from + point.character : null;
}

function select(view: EditorView, range: NavigationOrigin) {
  const a = Math.min(range.anchor, range.head),
    b = Math.max(range.anchor, range.head);
  const effects: StateEffect<unknown>[] = [
    EditorView.scrollIntoView(range.head, { y: "center" }),
  ];
  foldedRanges(view.state).between(a, b, (from, to) => {
    effects.push(unfoldEffect.of({ from, to }));
  });
  view.dispatch({ selection: range, effects });
  view.focus();
}

function fallbackNotice(reason: string) {
  switch (reason) {
    case "kotlin-jdk-unavailable":
      return msg("overview.navigationJavaHomeFallback");
    case "kotlin-gradle-unavailable":
      return msg("overview.navigationGradleHomeFallback");
    case "kotlin-model-unavailable":
      return msg("overview.navigationGradleFallback");
    case "go-workspace-unavailable":
      return msg("overview.navigationGoWorkspaceFallback");
    case "toolchain-unavailable":
      return msg("overview.navigationToolchainFallback");
    case "index-unavailable":
      return msg("overview.navigationIndexFallback");
    case "unsupported-language":
      return msg("overview.navigationLanguageFallback");
    default:
      return msg("overview.navigationFallback");
  }
}

/** Retained with the Overview store, not with an individual editor or the app. */
export function createProjectNavigation(
  api: DesktopAPI,
  store: OverviewStore,
  onReveal: (path: string) => void,
) {
  let session: Session | undefined,
    serial = 0,
    ownerKey = "";
  let history: Entry[] = [];
  let pending: { path: string; range: NavigationOrigin } | undefined;

  function start(s: Session) {
    s.launched = true;
    if (!s.starting) {
      const promise = api
        .startOverviewNavigation(s.scope, s.lease)
        .catch((): Start => ({
          kind: "unavailable",
          reason: "startup-failed",
        }));
      s.starting = promise;
      void promise.then((r) => {
        if (r.kind !== "ready" && s.starting === promise)
          s.starting = undefined;
      });
    }
    return s.starting;
  }
  function remember(path: string, origin: NavigationOrigin) {
    const file = store.getSnapshot().files[path];
    if (file)
      history = [
        ...history.slice(-49),
        {
          path,
          anchor: origin.anchor,
          head: origin.head,
          memory: new WeakRef(file.memory),
          diskVersion:
            file.text === file.document.text
              ? file.document.version
              : undefined,
        },
      ];
  }
  function request(view: EditorView, id = ++serial) {
    const s = session,
      snapshot = store.getSnapshot();
    const path = snapshot.active!,
      memory = snapshot.files[path]?.memory;
    const { selection, doc } = view.state;
    return {
      s,
      path,
      valid: () =>
        !!s &&
        s === session &&
        id === serial &&
        view.dom.isConnected &&
        view.state.doc === doc &&
        view.state.selection.eq(selection) &&
        store.getSnapshot().active === path &&
        store.getSnapshot().files[path]?.memory === memory,
    };
  }
  function reveal(
    view: EditorView,
    sourcePath: string,
    path: string,
    range: NavigationOrigin,
  ) {
    onReveal(path);
    if (path === sourcePath) select(view, range);
    else pending = { path, range };
  }
  // The host can discover a config change immediately before a definition.
  // Send all supported open tabs; filtering by the last activation's language
  // would omit, for example, JavaScript drafts after switching from Python.
  const documents = () => store.navigationDocuments(resolveNavigationLanguage);
  function unchanged(snapshot: NavDocument[]) {
    const now = documents();
    return (
      snapshot.length === now.length &&
      snapshot.every(
        (d, i) => d.path === now[i].path && d.version === now[i].version,
      )
    );
  }
  // A speculative hover may be superseded by a command, never the reverse:
  // the host cancels its previous definition request on the same lease.
  let foreground: number | undefined;
  async function lookup(
    view: EditorView,
    offset: number,
    hovering?: () => boolean,
  ) {
    if (hovering && foreground === serial) return;
    const id = hovering ? serial : ++serial;
    const attempt = request(view, id);
    const { s, path } = attempt;
    const valid = () => attempt.valid() && (!hovering || hovering());
    if (!s || !valid()) return;
    if (!hovering) foreground = id;
    try {
      const startup = await start(s);
      if (!valid() || startup.kind === "stale") return;
      if (startup.kind !== "ready") return { result: startup, path, valid };
      const docs = documents();
      if (!docs.some((d) => d.path === path)) return;
      const line = view.state.doc.lineAt(offset);
      let result: NavResult;
      try {
        result = await api.overviewDefinition(s.scope, s.lease, docs, path, {
          line: line.number - 1,
          character: offset - line.from,
        });
      } catch {
        result = { kind: "unavailable", reason: "server-unavailable" };
      }
      const validResult = () => valid() && unchanged(docs);
      if (!validResult() || result.kind === "stale") return;
      if (result.kind === "unavailable" && result.reason !== "file-refused")
        s.starting = undefined;
      return { result, path, valid: validResult };
    } finally {
      if (!hovering && id === foreground) foreground = undefined;
    }
  }
  function stop(s: Session) {
    if (s.launched) {
      s.launched = false;
      void api.stopOverviewNavigation(s.lease).catch(() => {});
    }
  }
  return {
    activate(scope: ScopeRef) {
      const key = JSON.stringify(scope);
      if (key !== ownerKey) {
        history = [];
        ownerKey = key;
      }
      session = { scope, lease: crypto.randomUUID() };
      return () => {
        if (session) stop(session);
        serial++;
        session = undefined;
        pending = undefined;
      };
    },
    leaveCode() {
      if (!session?.launched) return;
      serial++;
      stop(session);
      session = { scope: session.scope, lease: crypto.randomUUID() };
    },
    warm() {
      if (session) void start(session);
    },
    attach(path: string, view: EditorView) {
      if (!pending || !session || store.getSnapshot().active !== path) return;
      const target = pending;
      pending = undefined;
      if (target.path !== path) return;
      const { range } = target;
      if (Math.max(range.anchor, range.head) <= view.state.doc.length)
        select(view, range);
    },
    map(path: string, changes: ChangeDesc) {
      const memory = store.getSnapshot().files[path]?.memory;
      history = history.map((e) =>
        e.path !== path || e.memory.deref() !== memory
          ? e
          : {
              ...e,
              diskVersion: undefined,
              anchor: changes.mapPos(e.anchor),
              head: changes.mapPos(e.head),
            },
      );
    },
    fileAction(kind: "trash" | "rename", paths: string[], dest?: string) {
      serial++;
      history = history.flatMap((e) => {
        const root = paths.find(
          (p) => p === e.path || e.path.startsWith(p + "/"),
        );
        if (!root) return [e];
        return kind === "rename" && dest
          ? [{ ...e, path: dest + e.path.slice(root.length) }]
          : [];
      });
    },
    canBack: () => history.length > 0,
    remember,
    cancel() {
      serial++;
    },
    async back(view: EditorView, message: Callbacks["message"]) {
      const { valid, path } = request(view),
        entry = history.at(-1);
      if (!entry || !valid()) return;
      const opened = store.getSnapshot().files[entry.path];
      const ok = await store.revealNavigationFile(
        entry.path,
        valid,
        (text, version) => {
          if (
            ((!opened || opened.memory !== entry.memory.deref()) &&
              version !== entry.diskVersion) ||
            Math.max(entry.anchor, entry.head) > text.length
          ) {
            // A reset/discard changed the origin; do not strand older history behind it.
            history.pop();
            return false;
          }
          history.pop();
          reveal(view, path, entry.path, {
            anchor: entry.anchor,
            head: entry.head,
          });
          return true;
        },
      );
      if (!ok && valid()) message(msg("overview.navigationCannotOpen"));
    },
    async probe(view: EditorView, offset: number, hovering: () => boolean) {
      const match = await lookup(view, offset, hovering);
      if (!match?.valid()) return "missing";
      const { result } = match;
      if (result.kind === "unavailable" && result.reason !== "file-refused")
        return "local";
      return result.kind === "found" && result.targets.length
        ? "found"
        : "missing";
    },
    async go(
      view: EditorView,
      offset: number,
      origin: NavigationOrigin,
      callbacks: Callbacks,
    ) {
      const match = await lookup(view, offset);
      if (!match || !match.valid()) return;
      const { result, path, valid: validResult } = match;
      if (result.kind === "unavailable") {
        if (result.reason === "file-refused")
          return callbacks.message(msg("overview.navigationCannotOpen"));
        return callbacks.fallback(fallbackNotice(result.reason));
      }
      if (result.kind !== "found" || !result.targets.length)
        return callbacks.message(
          msg(
            result.kind === "missing" && result.reason === "outside-workspace"
              ? "overview.navigationOutsideWorkspace"
              : "overview.navigationMissing",
          ),
        );
      const follow = async (target: NavLocation) => {
        const ok = await store.revealNavigationFile(
          target.path,
          validResult,
          (text) => {
            const anchor = position(text, target.start),
              head = position(text, target.end);
            if (anchor === null || head === null || head < anchor) return false;
            if (
              target.path !== path ||
              anchor !== Math.min(origin.anchor, origin.head) ||
              head !== Math.max(origin.anchor, origin.head)
            )
              remember(path, origin);
            reveal(view, path, target.path, { anchor, head });
            return true;
          },
        );
        if (!ok && validResult())
          callbacks.message(msg("overview.navigationCannotOpen"));
      };
      if (result.targets.length === 1) await follow(result.targets[0]);
      else
        callbacks.choose(result.targets, (target) => {
          void follow(target);
        });
    },
  };
}
export type ProjectNavigation = ReturnType<typeof createProjectNavigation>;
