// @vitest-environment jsdom
import React, { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { RepositoryOperationPopup } from "../src/renderer/RepositoryActions";
import { useRepositoryActionController } from "../src/renderer/repository-action-controller";
import { failureText } from "../src/renderer/assistant/failure-evidence";
import type {
  AssistantSource,
  CaptureOptions,
} from "../src/renderer/assistant/compose";
import { FailureHelp } from "../src/renderer/assistant/FailureHelp";
import { LaunchForm } from "../src/renderer/LaunchForm";
import { selectCatalog } from "./helpers/select-catalog";
import { RunOutput } from "../src/renderer/RunOutput";
import { TerminalWorkspace } from "../src/renderer/TerminalWorkspace";
import { useNotifications } from "../src/renderer/notifications/useNotifications";
import type { Run } from "../src/shared/types";
import { t } from "../src/shared/i18n";
const captured: { opts: CaptureOptions; source: AssistantSource }[] = [];
vi.mock("../src/renderer/assistant/AssistantContext", () => ({
  useAssistant: () => ({ isOpen: false }),
  AssistantIcon: (props: CaptureOptions) => (
    <button
      aria-label={props.label}
      onClick={async () => {
        const source = await props.prepare({ hasFragments: false });
        if (!source) return;
        captured.push({ opts: props, source });
        await props.onPrepared?.();
      }}
    >
      ask
    </button>
  ),
}));
afterEach(() => {
  cleanup();
  captured.length = 0;
});
const refs = {
  alpha: "ee89a66b-dd1d-4aca-b62b-c6b12f7848ca",
  beta: "70f35b93-4cd5-4c46-bc3c-58c6bb80e53c",
};
const fake = {
  projectId: "a",
  year: "2026",
  topic: "alpha",
  branch: "feature/alpha",
  contextId: `ctx-${"a".repeat(64)}`,
  revision: "1fca14fc-5b06-43a5-85a7-f81a11f7461d",
};
it("keeps identical repository errors tied to their exact owners without sending panel logs", async () => {
  const verifyDiagnosticFailure = vi.fn(async () => true);
  const run = vi.fn(async (req: any) => ({
    ...req,
    contextId: req.context?.contextId,
    status: "error",
    error: "identical failure",
    diagnosticRef: { errorRef: req.projectId === "a" ? refs.alpha : refs.beta },
    log:
      req.projectId === "a"
        ? "fetched into the copy\nTOKEN_VALUE=canaryAlpha"
        : "published local branch\nTOKEN_VALUE=canaryBeta",
  }));
  window.goga = { runRepositoryAction: run, assistant: { verifyDiagnosticFailure } } as any;
  const anchor = createRef<HTMLDivElement>();
  function Screen() {
    const c = useRepositoryActionController();
    return (
      <>
        <div ref={anchor} />
        <button
          onClick={() =>
            void c.run(
              { action: "sync", projectId: "a", context: fake },
              "Alpha",
            )
          }
        >
          A
        </button>
        <button
          onClick={() => void c.run({ action: "sync", projectId: "b" }, "Beta")}
        >
          B
        </button>
        <RepositoryOperationPopup anchor={anchor} />
      </>
    );
  }
  render(<Screen />);
  await act(async () => {
    fireEvent.click(screen.getByText("A"));
    fireEvent.click(screen.getByText("B"));
  });
  const a = await screen.findByRole("dialog");
  expect(a.textContent).toContain("fetched into the copy");
  const askAlpha = await within(a).findByText("ask");
  await act(async () => fireEvent.click(askAlpha));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(captured[0].opts.owner).toEqual(fake);
  expect(captured[0].source.diagnosis?.ref).toBe(refs.alpha);
  expect(captured[0].source.text).toBe("");
  expect(captured[0].source.diagnosis?.question).not.toMatch(/fetched|published|canary|identical failure/);
  expect(verifyDiagnosticFailure).toHaveBeenCalledWith({scope: fake, ref: refs.alpha});
  await act(async () => captured[0].source.returnToSource!());
  const back = await screen.findByRole("dialog");
  expect(back.textContent).toContain("Alpha");
  await act(async () => fireEvent.keyDown(back, { key: "Escape" }));
  const b = await screen.findByRole("dialog");
  expect(b.textContent).toContain("Beta");
  expect(b.textContent).toContain("published local branch");
  const askBeta = await within(b).findByText("ask");
  await act(async () => fireEvent.click(askBeta));
  expect(captured[1].opts.owner).toBe("b");
  expect(captured[1].source.diagnosis?.ref).toBe(refs.beta);
  expect(captured[1].source.text).toBe("");
  expect(captured[1].source.id).not.toBe(captured[0].source.id);
  expect(verifyDiagnosticFailure).toHaveBeenCalledWith({scope:"b",ref:refs.beta});
  expect(run).toHaveBeenCalledTimes(2);
});
it("retains the exact native dialog and its existing retry button without invoking it", async () => {
  window.goga = { assistant: { verifyDiagnosticFailure: vi.fn(async () => true) } } as any;
  const retry = vi.fn();
  const ref = createRef<HTMLDialogElement>();
  render(
    <dialog ref={ref}>
      <button onClick={retry}>retry</button>
      <FailureHelp
        owner="owner1"
        occurrenceId="attempt-7"
        diagnosticRef={refs.alpha}
        action="read stages"
        error="timeout"
      />
    </dialog>,
  );
  const matches = ref.current!.matches.bind(ref.current);
  ref.current!.matches = (selector) =>
    selector === ":modal" ? ref.current!.open : matches(selector);
  ref.current!.showModal = function () {
    this.open = true;
  };
  ref.current!.close = function () {
    this.open = false;
  };
  ref.current!.showModal();
  const ask = await screen.findByText("ask");
  await act(async () => fireEvent.click(ask));
  expect(ref.current!.open).toBe(false);
  expect(captured[0].source.id).toBe(refs.alpha);
  expect(captured[0].source.text).toBe("");
  expect(retry).not.toHaveBeenCalled();
  await act(async () => captured[0].source.returnToSource!());
  expect(ref.current!.open).toBe(true);
  fireEvent.click(screen.getByText("retry"));
  expect(retry).toHaveBeenCalledOnce();
});
it("does not suspend non-modal inline readers nested inside a real modal or promote them on return", async () => {
  window.goga = { assistant: { verifyDiagnosticFailure: vi.fn(async () => true) } } as any;
  const outer = createRef<HTMLDialogElement>(),
    inline = createRef<HTMLDialogElement>();
  render(
    <dialog ref={outer} open aria-modal="true">
      <dialog ref={inline} open role="region">
        <FailureHelp
          owner="project"
          action="read history"
          diagnosticRef={refs.beta}
          error="unavailable"
        />
      </dialog>
    </dialog>,
  );
  for (const [ref, modal] of [
    [outer, true],
    [inline, false],
  ] as const) {
    const dialog = ref.current!,
      matches = dialog.matches.bind(dialog);
    dialog.matches = (selector) =>
      selector === ":modal" ? modal && dialog.open : matches(selector);
    dialog.close = vi.fn(() => {
      dialog.open = false;
    });
    dialog.showModal = vi.fn(() => {
      dialog.open = true;
    });
  }
  const ask = await screen.findByText("ask");
  await act(async () => fireEvent.click(ask));
  expect(outer.current!.open).toBe(false);
  expect(inline.current!.open).toBe(true);
  await act(async () => captured[0].source.returnToSource!());
  expect(outer.current!.showModal).toHaveBeenCalledOnce();
  expect(inline.current!.close).not.toHaveBeenCalled();
  expect(inline.current!.showModal).not.toHaveBeenCalled();
});
it("bounds diagnostics, never sends terminal controls, local paths, credential URLs or raw keys", () => {
  const text = failureText(
    "failure",
    "failure at step 1\nX_PROFILE_SECRET=canaryProfile\nAuthorization: Bearer canaryAuth\n" +
      "ssh://user:canaryUser@host/a /Users/canaryHome/project\n" +
      "\x1b]0;canaryTitle\x07\n-----BEGIN PRIVATE KEY-----\ncanaryKey\n-----END PRIVATE KEY-----\n" +
      "x".repeat(7000) +
      "\nlast step",
  );
  expect(text.length).toBeLessThanOrEqual(3000);
  expect(text).toContain("step 1");
  expect(text).toContain("last step");
  expect(text).not.toMatch(/canary|\x1b/);
});

it("hands off the exact visible run or Dashboard failure, never a neighboring failure", async () => {
  const run = {
    id: "run-a", projectId: "owner", pipeline: "fake", topic: "", branch: "main",
    status: "failed", startedAt: new Date().toISOString(), workflow: null, profile: null,
    error: "identical text", diagnosticRef: refs.alpha,
  } satisfies Run;
  const verifyDiagnosticFailure = vi.fn(async () => true);
  window.goga = { assistant: { verifyDiagnosticFailure } } as any;
  const { rerender } = render(<RunOutput run={run} />);
  const processFailure = await screen.findByText("ask");
  await act(async () => fireEvent.click(processFailure));
  expect(captured.at(-1)?.opts.owner).toBe("owner");
  expect(captured.at(-1)?.source.diagnosis?.ref).toBe(refs.alpha);
  expect(captured.at(-1)?.source.text).toBe("");

  rerender(<RunOutput run={run} viewError="identical text" viewDiagnosticRef={refs.beta} />);
  const dashboardFailure = await screen.findByText("ask");
  await act(async () => fireEvent.click(dashboardFailure));
  expect(captured.at(-1)?.opts.owner).toBe("owner");
  expect(captured.at(-1)?.source.diagnosis?.ref).toBe(refs.beta);
  expect(captured.at(-1)?.source.text).toBe("");

  rerender(<RunOutput run={run} viewError="identical text" />);
  expect(screen.queryByText("ask")).toBeNull();
  expect(captured).toHaveLength(2);
});

it("shows an unverified terminal catalog error without registering an occurrence or offering diagnostic help", async () => {
  const reportDiagnosticFailure = vi.fn();
  const verifyDiagnosticFailure = vi.fn(async () => true);
  window.goga = { assistant: { reportDiagnosticFailure, verifyDiagnosticFailure } } as any;
  const api = {
    request: vi.fn(async () => { throw Error("private context-specific error"); }),
    onChanged: () => () => {},
  } as any;
  render(<TerminalWorkspace scope="terminal-owner" api={api} />);
  await screen.findByText("private context-specific error");
  expect(reportDiagnosticFailure).not.toHaveBeenCalled();
  expect(verifyDiagnosticFailure).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", {name:t("assistantErrors.diagnose")})).toBeNull();
});

it("distinguishes notification maintenance failures from catalog read failures", async () => {
  const failure = Error("identical message from both notification producers");
  const snapshot = {
    revision: 1, records: [], throughSequence: 1, hasMore: false, unreadCount: 0,
    byProject: {}, byRun: {}, unreadRunIds: [], systemEnabled: false,
  };
  const notifications = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValue(failure);
  window.goga = {
    notifications,
    clearNotifications: vi.fn().mockRejectedValue(failure),
    onNotifications: () => () => {},
  } as any;
  const { result } = renderHook(() => useNotifications());
  await waitFor(() => expect(result.current.snapshot.throughSequence).toBe(1));
  await act(async () => { await result.current.clear(); });
  expect(result.current.error).toBe(failure.message);
  expect(result.current.errorOperation).toBe("app.notifications.clear");
  await act(async () => { await result.current.latest(); });
  expect(result.current.error).toBe(failure.message);
  expect(result.current.errorOperation).toBe("app.notifications.read");
});

it.each(["preview", "catalog", "profile change"] as const)(
  "offers an exact diagnostic turn for a %s preparation failure, not a legacy attachment",
  async (method) => {
    const ref = "ee89a66b-dd1d-4aca-b62b-c6b12f7848ca";
    const message = "Command goga pipeline review --profile goga --info exited with code 1";
    const failed = { diagnosticFailure: { message, ref, scope: "primary" } };
    const discover = vi.fn(async () => method === "catalog" ? failed : ({
      repository: "missing", projectSettings: { version: "v", profile: method === "profile change" ? "" : "goga" },
      pipelines: [{ id: "review", name: "Review" }], topics: [], workflows: ["review"],
      branches: [], currentBranch: "", profiles: [{name:"goga",source:"project"}],
    }));
    const preview = vi.fn(async ({profile}: {profile:string}) =>
      method === "profile change" && !profile
        ? { token:"preview", profile:null, workflow:"review", stages:[{ id:"stage", title:"Existing stage" }] }
        : failed);
    const launch = vi.fn();
    const reportDiagnosticFailure = vi.fn();
    const verifyDiagnosticFailure = vi.fn(async () => true);
    window.goga = { discover, preview, launch, assistant: { reportDiagnosticFailure, verifyDiagnosticFailure } } as any;
    render(<LaunchForm project={{ id:"primary", name:"Fixture", path:"/fixture" }}
      onCancel={vi.fn()} onLaunched={vi.fn()}/>);
    if (method === "profile change") {
      await screen.findByText("Existing stage");
      selectCatalog(screen.getByLabelText("Профиль"), "goga");
    }
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(message);
    const ask = await within(alert).findByText("ask");
    await act(async () => fireEvent.click(ask));
    expect(captured[0].opts.owner).toBe("primary");
    expect(captured[0].source.diagnosis?.ref).toBe(ref);
    expect(captured[0].source.diagnosis?.question).not.toContain(message);
    expect(captured[0].source.text).toBe("");
    expect(verifyDiagnosticFailure.mock.calls).toEqual([
      [{scope:"primary",ref}],[{scope:"primary",ref}],
    ]);
    expect(reportDiagnosticFailure).not.toHaveBeenCalled();
    expect(preview).toHaveBeenCalledTimes(method === "profile change" ? 2 : method === "preview" ? 1 : 0);
    expect(launch).not.toHaveBeenCalled();
  },
);


it("waits for exact verification and keeps the source open if the error is cleared before clicking", async () => {
  let admit!: (allowed: boolean) => void;
  const verifyDiagnosticFailure = vi.fn()
    .mockReturnValueOnce(new Promise<boolean>(resolve => { admit = resolve; }))
    .mockResolvedValueOnce(false);
  const suspend = vi.fn();
  window.goga = { assistant: { verifyDiagnosticFailure } } as any;
  render(<FailureHelp owner="original" diagnosticRef={refs.alpha} action="read" error="local error" suspend={suspend}/>);
  expect(screen.queryByText("ask")).toBeNull();
  expect(verifyDiagnosticFailure).toHaveBeenCalledExactlyOnceWith({scope:"original", ref:refs.alpha});
  await act(async () => { admit(true); });
  const ask = await screen.findByText("ask");
  await act(async () => fireEvent.click(ask));
  expect(screen.queryByText("ask")).toBeNull();
  expect(screen.getByRole("status")).toBeTruthy();
  expect(captured).toEqual([]);
  expect(suspend).not.toHaveBeenCalled();
});
