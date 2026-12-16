// Production components; only the owner selector, data transport and fixture content are synthetic.
import React, { useLayoutEffect, useRef, useState } from "react";
import { TerminalSurface } from "../../src/renderer/TerminalSurface";
import { useDashboardViewport } from "../../src/renderer/useDashboardViewport";
import "../../src/renderer/TerminalWorkspace.css";
import { createRoot } from "react-dom/client";
import { EditorView } from "@codemirror/view";
import {
  AssistantProvider,
  AssistantHeader,
} from "../../src/renderer/assistant/AssistantContext";
import { DocumentHelp } from "../../src/renderer/assistant/ProjectDocumentHelp";
import { ProjectCatalogHelp } from "../../src/renderer/assistant/ProjectCatalogHelp";
import { FailureHelp } from "../../src/renderer/assistant/FailureHelp";
import { scopeKey } from "../../src/renderer/assistant/compose";
import { setLocale, t } from "../../src/shared/i18n";
import "../../src/renderer/style.css";
import "../../src/renderer/notifications/Notifications.css";

const params = new URLSearchParams(location.search);
setLocale(params.get("locale") === "ru" ? "ru" : "en");
const ids = {
  projectId: "fixture",
  contextId: "a",
  branch: "a",
  topic: "a",
  year: "2026",
  revision: "one",
} as const;
const owner = (id: string) =>
  id === "primary"
    ? "fixture"
    : { ...ids, contextId: id, topic: id, branch: id };
const diagnosticRef = "7e76b033-52d2-4bb4-95c4-15d14b76cb0f";
const table = new Map(),
  writes: string[] = [];
const chat = (h: string) => {
  if (!table.has(h)) table.set(h, { handle: h, generation: 0, messages: [], desktopDiagnostics: true });
  return table.get(h);
};
const api = {
  verifyDiagnosticFailure: async ({ scope, ref }: { scope: Parameters<typeof scopeKey>[0]; ref: string }) =>
    ref === diagnosticRef && scopeKey(scope) === scopeKey(ids),
  listConnections: async () => [
    { id: "fixture", name: "Isolated adapter", agent: "qwen", envKeys: [] },
  ],
  open: async (s: any) => structuredClone(chat(scopeKey(s))),
  permissions: async () => [],
  saveComposer: async (h: string, g: number, p: any) => {
    if (chat(h).generation === g) chat(h).composer = structuredClone(p);
  },
  send: async (h: string, g: number, p: any) => {
    const c = chat(h);
    if (g !== c.generation) throw Error("stale");
    writes.push(JSON.stringify(p));
    c.messages.push(
      { role: "user", text: p.question },
      { role: "assistant", text: "Synthetic response",
        ...(p.question === "Decline a synthetic pipeline" && {
          intent: p.intent, catalogProposalId: "a".repeat(64),
          proposal: { name: "fixture-draft", text: "name: Synthetic pipeline" },
        }) },
    );
    return structuredClone(c);
  },
  dismissCatalogProposal: async (h: string, g: number, i: number, id: string) => {
    const c = chat(h), m = c.messages[i];
    if (c.generation !== g || !m?.proposal || m.catalogProposalId !== id) throw Error("stale");
    m.dismissedCatalogProposal = m.proposal.name;
    delete m.proposal;
    delete m.catalogProposalId;
  },
  beginReset: async (h: string, g: number, immediate?: true) => {
    const c = chat(h);
    if (c.generation !== g || !c.messages.length) throw Error("stale");
    c.generation++;
    if (!immediate) {
      const ticket = { token: crypto.randomUUID(), expiresAt: Date.now() + 5000, previousMessages: c.messages };
      c.resetUndo = ticket;
      setTimeout(() => { if (c.resetUndo === ticket) delete c.resetUndo; }, 5000);
    }
    c.messages = [];
    return structuredClone(c);
  },
  undoReset: async (h: string, g: number, token: string) => {
    const c = chat(h), ticket = c.resetUndo;
    if (c.generation !== g || ticket?.token !== token || Date.now() >= ticket.expiresAt) throw Error("stale");
    c.messages = [...ticket.previousMessages, ...c.messages];
    delete c.resetUndo;
    return structuredClone(c);
  },
  cancel: async () => {},
};
const bridge = (window as any).fixtureSurface;
Object.defineProperty(window, "goga", {
  value: {
    assistant: api,
    setDashboardViewport: (bounds: unknown) =>
      bridge.bounds("dashboard", bounds),
  },
});
const termApi = {
  onChanged: () => () => {},
  request: (req: any) =>
    req.kind === "activate"
      ? bridge.bounds("terminal", req.bounds).then(() => true)
      : req.kind === "hide" ? bridge.bounds("terminal", null) : Promise.resolve(null),
};
const report = (e: unknown) => {
  throw e;
};
function Native({ mode }: { mode: string }) {
  const dashboard = useDashboardViewport(report);
  if (mode === "dashboard")
    return <div ref={dashboard} className="scroll-area" style={{ flex: 1 }} />;
  if (mode === "terminal")
    return (
      <TerminalSurface
        api={termApi as any}
        scope="fixture"
        revision="one"
        tabId="t"
        session={{ sessionId: "s", generation: "g" }}
        onError={report}
      />
    );
  return null;
}
function Editor({ id }: { id: string }) {
  const el = useRef<HTMLDivElement>(null),
    editor = useRef<EditorView | null>(null);
  const [ready, setReady] = useState(false);
  const path = ".goga/pipelines/development.yml",
    text = "visible-" + id + "\nprivate-other-line";
  const doc = React.useMemo(
    () => ({ relativePath: path, version: "one", exists: true, text }),
    [text],
  );
  const store = React.useMemo(
    () => ({ get: () => ({ text, document: doc }), editorIdentity: () => doc, projectRevision: () => 1 }),
    [doc],
  );
  useLayoutEffect(() => {
    if (!el.current) return;
    const cm = new EditorView({ doc: text, parent: el.current });
    editor.current = cm;
    cm.dispatch({ selection: { anchor: 0, head: ("visible-" + id).length } });
    setReady(true);
    return () => {
      cm.destroy();
      editor.current = null;
    };
  }, [id]);
  const scope = owner(id);
  return (
    <>
      <div ref={el} />
      <ProjectCatalogHelp kind="pipeline" owner={scope} catalog={[]} store={store as any} active disabled={false} />
      <DocumentHelp
        path={path}
        source={
          {
            scope: "project",
            projectId: "fixture",
            ...(typeof scope === "string" ? {} : { context: scope }),
            target: { kind: "pipeline", name: "development" },
          } as any
        }
        store={store as any}
        editor={() => editor.current}
        ready={ready}
      />
    </>
  );
}
function Shell() {
  const [id, set] = useState("primary"),
    [mode, setMode] = useState("none"),
    dialog = useRef<HTMLDialogElement>(null);
  return (
    <AssistantProvider
      owner={owner(id) as any}
      label={id}
      screen="overview"
      navigate={(s, admit) => {
        admit();
        set(s && typeof s === "object" ? s.contextId : "primary");
      }}
      settings={() => {}}
    >
      <div className="app-shell">
        <header className="titlebar">
          <div className="wordmark">
            <b>Go</b>ga <small>DESKTOP</small>
          </div>
          <AssistantHeader />
          <div className="notifications-anchor">
            <button
              className="notification-bell"
              aria-label="Fixture notifications"
            >
              ♢
            </button>
          </div>
        </header>
        <aside>Projects</aside>
        <main className="main-area">
          <div>
            {["none", "dashboard", "terminal"].map((n) => (
              <button key={n} data-mode={n} onClick={() => setMode(n)}>
                {n}
              </button>
            ))}
          </div>
          {["primary", "a", "b"].map((i) => (
            <button key={i} data-workspace={i} onClick={() => set(i)}>
              {i}
            </button>
          ))}
          <button data-error onClick={() => dialog.current?.showModal()}>
            Operation details
          </button>
          <dialog ref={dialog}>
            <h2>Update</h2>
            <div>Synthetic error — attempt A</div>
            <button onClick={() => dialog.current?.close()}>
              Dismiss fixture
            </button>
            <FailureHelp
              owner={owner("a") as any}
              action="Update A"
              diagnosticRef={diagnosticRef}
              log={"line\n".repeat(100) + "API_TOKEN=do-not-send"}
              error="Simulated conflict"
            />
          </dialog>
          <Editor key={id} id={id} />
          <Native mode={mode} />
        </main>
      </div>
    </AssistantProvider>
  );
}
createRoot(document.getElementById("root")!).render(<Shell />);
Object.assign(window, { fixtureI18n: t, fixtureWrites: writes, fixtureDiagnosticRef: diagnosticRef });
