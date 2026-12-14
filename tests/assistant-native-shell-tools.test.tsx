// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { AssistantApprovalCard } from "../src/renderer/assistant/AssistantApprovalCard";
import { ToolActivity } from "../src/renderer/assistant/ToolReceipt";
import { setLocale } from "../src/shared/i18n";

test("Tools displays the exact approved native Bash command, captured output and its actual exit code", () => {
  setLocale("en");
  const command = "source ./verify.sh";
  render(
    <ToolActivity
      activity={[
        {
          id: 1,
          name: "shell",
          state: "completed",
          argument: command,
          receipt: JSON.stringify({
            operation: "shell",
            exitCode: 7,
            output: "explanation from the command",
            ignored: "never render this",
          }),
        },
      ]}
    />,
  );
  fireEvent(
    screen.getByText("Tools · 1").closest("details")!,
    new Event("toggle"),
  );
  const tools = screen.getByText("Tools · 1").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const row = within(tools).getByRole("listitem");
  const tool = row.querySelector("details")!;
  tool.open = true;
  fireEvent(tool, new Event("toggle"));
  expect(within(row).getByText(command)).toBeTruthy();
  expect(within(row).getByText("Exit code")).toBeTruthy();
  expect(within(row).getByText("7")).toBeTruthy();
  expect(within(row).getByText("explanation from the command")).toBeTruthy();
  expect(within(row).queryByText("never render this")).toBeNull();
});

test("shows the broker-verified stages in the original native Bash row", () => {
  setLocale("en");
  const command = "goga pipeline fixture --info";
  const panel = render(<ToolActivity activity={[{
    id: 2,
    name: "shell",
    state: "completed",
    argument: command,
    receipt: JSON.stringify({
      operation: "pipeline_info", path: ".goga/pipelines/fixture.yml",
      exitCode: 0, stageCount: 2, stageIds: ["read", "verify"],
      output: "unrecognized output that must not be rendered",
    }),
  }]} />);
  const tools = within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const row = within(tools).getByRole("listitem");
  expect(within(row).getByText("Bash")).toBeTruthy();
  expect(within(row).getByText("Completed")).toBeTruthy();
  const tool = row.querySelector("details")!;
  tool.open = true;
  fireEvent(tool, new Event("toggle"));
  expect(within(row).getByText(command)).toBeTruthy();
  expect(within(row).getByText("Exit code")).toBeTruthy();
  expect(within(row).getByText("0")).toBeTruthy();
  expect(within(row).getByText("read verify")).toBeTruthy();
  expect(within(row).queryByText(/unrecognized output/)).toBeNull();
});

test.each([
  ["review_unavailable", "Desktop could not prepare this edit for approval. This action did not change the file."],
  ["save_unverified", "Desktop could not verify the write. Check the file before retrying."],
])("explains the native edit failure %s in its Tools row", (reason, message) => {
  setLocale("en");
  const panel = render(<ToolActivity activity={[{
    id: 3,
    name: "patch",
    state: "failed",
    receipt: JSON.stringify({ operation: "patch", reason }),
  }]} />);
  const tools = within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const row = within(tools).getByRole("listitem");
  const tool = row.querySelector("details")!;
  tool.open = true;
  fireEvent(tool, new Event("toggle"));
  expect(within(row).getByText("Failed")).toBeTruthy();
  expect(within(row).getByText(message)).toBeTruthy();
  expect(within(row).getByText("Edit a file")).toBeTruthy();
});

test("counts a native skill load alongside Bash and shows its live status without its instructions", () => {
  setLocale("en");
  const bash = { id: 1, name: "shell", state: "completed" } as const;
  const skill = { id: 2, name: "skill", argument: "goga-pipeline-yaml", state: "running" } as const;
  const panel = render(<ToolActivity activity={[bash, skill]} />);
  const tools = screen.getByText("Tools · 2").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const [bashRow, skillRow] = within(tools).getAllByRole("listitem");
  expect(within(bashRow).getByText("Bash")).toBeTruthy();
  expect(within(skillRow).getByText("Skill: goga-pipeline-yaml")).toBeTruthy();
  expect(within(skillRow).getByText("Running")).toBeTruthy();

  panel.rerender(<ToolActivity activity={[bash, {
    ...skill, state: "completed", receipt: "PRIVATE SKILL INSTRUCTIONS",
  }]} />);
  expect(screen.getByText("Tools · 2")).toBeTruthy();
  expect(within(skillRow).getByText("Completed")).toBeTruthy();
  expect(skillRow.querySelector("details")).toBeNull();
  expect(screen.queryByText(/PRIVATE SKILL INSTRUCTIONS/)).toBeNull();
  try {
    act(() => setLocale("ru"));
    expect(within(skillRow).getByText("Скилл: goga-pipeline-yaml")).toBeTruthy();
    expect(within(skillRow).getByText("Завершено")).toBeTruthy();
  } finally {
    act(() => setLocale("en"));
  }
});

test("shows the name of a qualified native skill, never its instructions", () => {
  setLocale("en");
  const panel = render(<ToolActivity activity={[{id:1,name:"skill",state:"completed",
    argument:"sample:design",receipt:"DO NOT SHOW SKILL TEXT"}]} />);
  const tools = within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  expect(within(tools).getByText("Skill: sample:design")).toBeTruthy();
  expect(panel.container.textContent).not.toContain("DO NOT SHOW");
});

test.each([
  ["outside-workspace","diagram.html","File name","This file is outside the current project or topic. Desktop did not offer it for approval."],
  ["not-approved","docs/diagram.html","Path","The write was not approved."],
  ["review-changed","src/workflow.yml","Path","The file changed before the edit could be applied."],
])("shows the actual native file tool and safe target when a write fails: %s", (reason,path,field,message) => {
  setLocale("en");
  const panel=render(<ToolActivity activity={[{id:1,name:"file.edit",state:"failed",receipt:JSON.stringify({
    operation:"file.edit", tool:"Write", path, reason, content:"DO NOT SHOW FILE BYTES"
  })}]} />);
  const tools=within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open=true; fireEvent(tools,new Event("toggle"));
  const row=within(tools).getByRole("listitem");
  const call=row.querySelector("details")!;
  call.open=true; fireEvent(call,new Event("toggle"));
  for (const label of ["Write",field,path,message]) expect(within(row).getByText(label)).toBeTruthy();
  expect(row.textContent).not.toContain("DO NOT SHOW");
  expect(row.textContent).not.toContain("No result was recorded.");
});

test("explains a Write without the required file path or content instead of implying Tools lost the input", () => {
  setLocale("en");
  const panel=render(<ToolActivity activity={[{id:1,name:"file.edit",state:"failed",receipt:JSON.stringify({
    operation:"file.edit",tool:"Write",reason:"missing-write-arguments",content:"PRIVATE SYNTHETIC FILE",
  })}]} />);
  const tools=within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open=true; fireEvent(tools,new Event("toggle"));
  const row=within(tools).getByRole("listitem"), call=row.querySelector("details")!;
  call.open=true; fireEvent(call,new Event("toggle"));
  expect(within(row).getByText("Not supplied")).toBeTruthy();
  expect(within(row).getByText("Write did not run: the file path and content were missing.")).toBeTruthy();
  expect(row.textContent).not.toMatch(/No input was recorded|PRIVATE SYNTHETIC/);
});

test("never renders a native file payload as a raw receipt", () => {
  setLocale("en");
  const panel=render(<ToolActivity activity={[{id:1,name:"file.edit",state:"failed",receipt:"DO NOT SHOW RAW DATA"}]} />);
  const tools=within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open=true; fireEvent(tools,new Event("toggle"));
  const row=within(tools).getByRole("listitem");
  const call=row.querySelector("details")!;
  call.open=true; fireEvent(call,new Event("toggle"));
  expect(row.textContent).not.toContain("DO NOT SHOW");
});

test("does not display an invalid skill id or output from a malformed skill activity", () => {
  setLocale("en");
  const panel = render(<ToolActivity activity={[{
    id: 1, name: "skill", state: "failed", argument: "/private/fixture/SKILL.md",
    receipt: "AN UNEXPECTED SKILL BODY",
  }]} />);
  const tools = within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const row = within(tools).getByRole("listitem");
  expect(within(row).getByText("Skill")).toBeTruthy();
  expect(within(row).getByText("Failed")).toBeTruthy();
  expect(row.querySelector("details")).toBeNull();
  expect(screen.queryByText(/\/private\/fixture|AN UNEXPECTED SKILL BODY/)).toBeNull();
});

test("counts and expands native workspace reads and searches without exposing results", () => {
  setLocale("en");
  const read = { id: 1, name: "read", state: "completed", argument: "src/project.ts",
    receipt: JSON.stringify({ operation: "read", output: "PRIVATE FILE CONTENTS" }) } as const;
  const glob = { id: 2, name: "glob", state: "running", argument: "**/*.goga.yml" } as const;
  const grep = { id: 3, name: "grep", state: "failed", argument: "goga|pipeline",
    receipt: "PRIVATE SEARCH RESULTS" } as const;
  const panel = render(<ToolActivity activity={[read, glob, grep]} />);
  const tools = within(panel.container).getByText("Tools · 3").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const rows = within(tools).getAllByRole("listitem");
  const checks = [
    [read, "Read", "Completed", "Path"],
    [glob, "Glob", "Running", "Pattern"],
    [grep, "Grep", "Failed", "Query"],
  ] as const;
  checks.forEach(([entry, title, status, label], index) => {
    const row = rows[index];
    expect(within(row).getByText(title)).toBeTruthy();
    expect(within(row).getByText(status)).toBeTruthy();
    expect(within(row).queryByText(entry.argument)).toBeNull();
    const tool = row.querySelector("details")!;
    tool.open = true;
    fireEvent(tool, new Event("toggle"));
    expect(within(row).getByText(label)).toBeTruthy();
    expect(within(row).getByText(entry.argument)).toBeTruthy();
    expect(within(row).queryByText(/Tool response|PRIVATE/)).toBeNull();
  });
  panel.rerender(<ToolActivity activity={[read, { ...glob, state: "completed" }, grep]} />);
  expect(within(rows[1]).getByText("Completed")).toBeTruthy();
  expect(within(rows[1]).getByText(glob.argument)).toBeTruthy();
  expect(within(panel.container).getByText("Tools · 3")).toBeTruthy();
  try {
    act(() => setLocale("ru"));
    expect(within(rows[1]).getByText("Glob")).toBeTruthy();
    expect(within(rows[1]).getByText("Шаблон")).toBeTruthy();
  } finally {
    act(() => setLocale("en"));
  }
});

test("distinguishes native Grep from a saved Desktop workspace search in either locale", () => {
  setLocale("en");
  const panel = render(<ToolActivity activity={[
    { id: 1, name: "grep", argument: "needle", state: "completed" },
    { id: 2, name: "workspace_search", argument: "needle", state: "completed" },
  ]} />);
  const tools = within(panel.container).getByText("Tools · 2").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const [native, desktop] = within(tools).getAllByRole("listitem");
  expect(within(native).getByText("Grep")).toBeTruthy();
  expect(within(desktop).getByText("Search workspace")).toBeTruthy();
  try {
    act(() => setLocale("ru"));
    expect(within(native).getByText("Grep")).toBeTruthy();
    expect(within(desktop).getByText("Поиск по проекту")).toBeTruthy();
  } finally {
    act(() => setLocale("en"));
  }
});

test.each([
  ["read", undefined],
  ["read", "/private/fixture/should-not-render"],
  ["grep", "first line\nshould-not-render"],
] as const)("does not show an unsafe or missing %s argument or any raw result", (name, argument) => {
  setLocale("en");
  const panel = render(<ToolActivity activity={[{
    id: 1, name, argument, state: "failed", receipt: "UNEXPECTED PRIVATE OUTPUT",
  }]} />);
  const tools = within(panel.container).getByText("Tools · 1").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const row = within(tools).getByRole("listitem");
  const tool = row.querySelector("details")!;
  tool.open = true;
  fireEvent(tool, new Event("toggle"));
  expect(within(row).getByText(name==="read" ? "No file path was recorded." : "No input was recorded.")).toBeTruthy();
  expect(within(row).queryAllByText(/Tool response|UNEXPECTED PRIVATE OUTPUT|should-not-render/)).toEqual([]);
});

test("shows a read with an unconfirmed outcome without attributing it to the user", () => {
  setLocale("en");
  const panel=render(<ToolActivity activity={[{id:1,name:"read",state:"unknown",argument:"…/diagram.png"}]}/>);
  const tools=panel.container.querySelector("details")!;
  tools.open=true;fireEvent(tools,new Event("toggle"));
  const row=within(tools).getByRole("listitem"), details=row.querySelector("details")!;
  details.open=true;fireEvent(details,new Event("toggle"));
  expect(within(row).getByText("…/diagram.png")).toBeTruthy();
  expect(within(row).getByText("Desktop did not receive a final status for this read.")).toBeTruthy();
  expect(within(row).queryByText("Cancelled")).toBeNull();
});

test.each([
  [0, "", "", false, "Completed"],
  [7, "first line\n  second line", "fixture error\n", true, "Failed"],
] as const)("shows one Claude Bash result with call directory, exit code and output (%s)", (exitCode, stdout, stderr, truncated, stateLabel) => {
  setLocale("en");
  const command = "printf '%s\\n' 'fixture'; exit " + exitCode;
  const workingDirectory = "/private/tmp/fixture/current";
  const receipt = JSON.stringify({
    operation: "bash", command, workingDirectory, stdout, stderr, exitCode,
    ...(truncated && {truncated: true}),
    unknownField: "ignored private metadata",
  });
  const {container} = render(<ToolActivity activity={[{
    id: 4, name: "bash", state: exitCode === 0 ? "completed" : "failed", receipt,
  }]} receipts={[receipt]} />);
  const tools = within(container).getByText("Tools · 1").closest("details")!;
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const row = within(tools).getByRole("listitem");
  expect(within(row).getByText("Bash")).toBeTruthy();
  expect(within(row).getByText(stateLabel)).toBeTruthy();
  const details = row.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  const content = within(row);
  expect(content.getByText("Working directory")).toBeTruthy();
  expect(content.getByText(workingDirectory)).toBeTruthy();
  expect(content.getByText(command)).toBeTruthy();
  expect(content.getByText("Exit code")).toBeTruthy();
  expect(content.getByText(String(exitCode))).toBeTruthy();
  if (stdout)
    expect(content.getByLabelText("Standard output").textContent).toBe(stdout);
  else
    expect(content.queryByLabelText("Standard output")).toBeNull();
  if (stderr)
    expect(content.getByLabelText("Standard error").textContent).toBe(stderr);
  else
    expect(content.queryByLabelText("Standard error")).toBeNull();
  expect(!!content.queryByText("Only part of the output is shown.")).toBe(truncated);
  expect(content.queryByText(/ignored private metadata|No result was recorded/)).toBeNull();
});

test.each([
  [{ output: "Native Bash denied the requested network permission." }, "Native Bash denied the requested network permission."],
  [{ exitCode: 13 }, "13"],
] as const)("shows the available Bash result without inventing a missing command (%j)", (outcome, shown) => {
  const row = expandFailedBash(JSON.stringify({
    operation: "bash", workingDirectory: "/fixture/topic", ...outcome, unknownField: "private metadata",
  }));
  expect(row.getByText("/fixture/topic")).toBeTruthy();
  expect(row.getByText(shown)).toBeTruthy();
  expect(row.queryByText("Command")).toBeNull();
  expect(row.queryByText("No result was recorded.")).toBeNull();
  expect(Boolean(row.queryByText("Exit code"))).toBe("exitCode" in outcome);
  expect(row.queryByText(/private metadata/)).toBeNull();
});

test("shows the exact 17,675-byte native Bash script before a decision, including its last line", () => {
  setLocale("en");
  const start = "node <<'NODE'\n// ", end = "\nconsole.log('fixture tail');\nNODE";
  const command = start + "x".repeat(17_675 - start.length - end.length) + end;
  const decisions: boolean[] = [];
  const { container } = render(<AssistantApprovalCard
    scopeLabel="Fixture topic" title="Bash" bashPreview="stock" stockPatch={false}
    busy={false} approveDisabled={false} decide={allow => decisions.push(allow)}
    permission={{ id: "fixture", label: "bash", mutates: true,
      detail: 'Working directory: "/fixture/topic"\n\n' + command }}
  />);
  const card = within(container);
  const preview = card.getByRole("region", { name: "Bash command with line numbers" });
  expect(preview.querySelector("code")?.textContent).toBe(command);
  expect(decisions).toEqual([]);
  fireEvent.click(card.getByRole("button", { name: "Approve" }));
  expect(decisions).toEqual([true]);
});

test.each([
  '{"unverified":"raw tool data"}',
  '{"operation":"bash","output":{"unverified":"raw tool data"}}',
  '{"operation":"bash","output":"raw tool data"',
  JSON.stringify({ operation: "bash", output: "raw tool data".repeat(1024) }),
])("does not render malformed or oversized raw Bash data", (receipt) => {
  const row = expandFailedBash(receipt);
  expect(row.getByText("No result was recorded.")).toBeTruthy();
  expect(row.queryByText(/raw tool data/)).toBeNull();
});

function expandFailedBash(receipt: string) {
  setLocale("en");
  const panel = render(<ToolActivity activity={[{ id: 1, name: "bash", state: "failed", receipt }]} />);
  const list = within(panel.container).getByText("Tools · 1").closest("details")!;
  list.open = true;
  fireEvent(list, new Event("toggle"));
  const row = within(list).getByRole("listitem");
  const details = row.querySelector("details")!;
  details.open = true;
  fireEvent(details, new Event("toggle"));
  return within(row);
}

test("shows known inputs and safe outcomes for Desktop workspace tools", () => {
  setLocale("en");
  const panel = render(<ToolActivity activity={[
    { id: 1, name: "workspace_list", state: "completed",
      receipt: JSON.stringify({ operation: "workspace_list", path: "", read: true }) },
    { id: 2, name: "workspace_read", state: "failed", argument: "missing.md", readFailure: "not_found" },
    { id: 3, name: "workspace_find", state: "completed", argument: "**/*.yml",
      receipt: JSON.stringify({ operation: "workspace_find", path: ".goga", read: true }) },
  ]} />);
  const list = within(panel.container).getByText("Tools · 3").closest("details")!;
  list.open = true;
  fireEvent(list, new Event("toggle"));
  const [root, failed, glob] = within(list).getAllByRole("listitem");
  for (const row of [root, failed, glob]) {
    const details = row.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(within(row).queryAllByText(/No (input|result) was recorded/)).toEqual([]);
  }
  expect(within(root).getByText("Workspace root")).toBeTruthy();
  expect(within(root).getByText("Read completed. Raw output is not saved in the chat.")).toBeTruthy();
  expect(within(failed).getByText("missing.md")).toBeTruthy();
  expect(within(failed).getByText("File not found in this workspace.")).toBeTruthy();
  expect(within(glob).getByText("**/*.yml")).toBeTruthy();
  expect(within(glob).getByText(".goga")).toBeTruthy();
});

test("background Bash stays one row; Stop uses only the public job ID; exit is not inferred from dispatch",async()=>{
  setLocale("en");
  const id="12345678-0000-4000-8000-111111111111", calls:string[]=[];
  const data={id,state:"running" as const};
  const rows=[{id:4,name:"shell",state:"completed" as const,argument:"start-service",background:data}];
  const actions={onStopBackground:async(id:string)=>{calls.push(id);return true;}};
  const el=render(<ToolActivity activity={rows} backgroundTasks={[data]} {...actions}/>);
  const pane=within(el.container);
  const tools=pane.getByText("Tools · 1").closest("details")!; tools.open=true; fireEvent(tools,new Event("toggle"));
  const detail=pane.getByText("Bash").closest("details")!;detail.open=true;fireEvent(detail,new Event("toggle"));
  expect(pane.queryByText("Exit code")).toBeNull();
  await act(async()=>{fireEvent.click(pane.getByRole("button",{name:"Stop command"}));});
  expect(calls).toEqual([id]);
  el.rerender(<ToolActivity activity={rows} backgroundTasks={[{id,state:"failed",exitCode:37,output:"native exit"}]} {...actions}/>);
  expect(pane.getByText("Failed")).toBeTruthy(); expect(pane.getByText("37")).toBeTruthy();
  expect(pane.getByText("native exit")).toBeTruthy();expect(pane.queryByRole("button",{name:"Stop command"})).toBeNull();
});

const readFixturePath = "/fixture/topic/.goga/workflows/postmortems:report.yml";

function showReadApproval(detail: string, mutates = false) {
  const decisions: boolean[] = [];
  const {container} = render(<AssistantApprovalCard
    permission={{id:"fixture-read",label:"read",detail,mutates}}
    scopeLabel="Fixture topic" title="read" stockPatch={false}
    busy={false} approveDisabled={false} decide={allow => decisions.push(allow)}
  />);
  return {container, card:within(container), decisions};
}

test.each([
  ["Claude", JSON.stringify({file_path:readFixturePath}, null, 2), "en", "Read this file?"],
  ["OpenCode", "read\n" + JSON.stringify({path:readFixturePath}), "ru", "Прочитать файл?"],
] as const)("read approval (%s) shows the filename and exact path without opening raw arguments", (_route, detail, locale, heading) => {
  setLocale(locale);
  try {
    const {container, card, decisions} = showReadApproval(detail);
    expect(card.getByRole("heading", {name:heading})).toBeTruthy();
    const name = card.getByText("postmortems:report.yml", {exact:true});
    expect(name.closest("details")).toBeNull();
    const fullPath = card.getByText((_s, el) => !!el && el.textContent === readFixturePath &&
      !Array.from(el.children).some(child => child.textContent === readFixturePath));
    expect(fullPath.closest("details")).toBeNull();
    expect(card.queryAllByRole("term")).toHaveLength(0);
    const raw = container.querySelector("details")!;
    expect(raw.open).toBe(false);
    fireEvent.click(raw.querySelector("summary")!);
    expect(raw.open).toBe(true);
    expect(within(raw).getByRole("region").textContent).toBe(detail.replace(/^read\n/,""));
    expect(decisions).toEqual([]);
  } finally { setLocale("en"); }
});

test.each(["Approve", "Reject"] as const)("read approval shows requested ranges before %s and keeps the decision unchanged", (action) => {
  setLocale("en");
  const {card, container, decisions} = showReadApproval(JSON.stringify({
    file_path:"/fixture/topic/review.pdf", offset:12, limit:43, pages:"7-9",
  }));
  expect(card.getByRole("heading", {name:"Read this file?"})).toBeTruthy();
  const collapsed = container.cloneNode(true) as HTMLElement;
  collapsed.querySelectorAll("details").forEach(node => node.remove());
  for (const value of ["12","43","7-9"]) expect(collapsed.textContent).toContain(value);
  expect(decisions).toEqual([]);
  fireEvent.click(card.getByRole("button", {name:action}));
  expect(decisions).toEqual([action === "Approve"]);
});

test.each([
  ["invalid path", '{"file_path":17}', false],
  ["unrecognized option", '{"file_path":"/fixture/topic/file","newOption":"retain me"}', false],
  ["malformed JSON", 'read\n{"path":', false],
  ["mutating request", '{"file_path":"/fixture/topic/file"}', true],
] as const)("read approval retains the full generic preview for %s", (_reason, detail, mutates) => {
  setLocale("en");
  const {card, container} = showReadApproval(detail,mutates);
  expect(card.getByRole("heading", {name:"Approve this action?"})).toBeTruthy();
  expect(container.querySelector("pre")?.textContent).toBe(detail);
});

function showSearchApproval(label: "grep" | "glob",detail:string,mutates=false) {
  const votes:boolean[]=[];
  const {container}=render(<AssistantApprovalCard permission={{id:"fixture-search", label, detail, mutates}}
    scopeLabel="Fixture topic" title={label} stockPatch={false} busy={false} approveDisabled={false}
    decide={allow=>votes.push(allow)} />);
  return {container, card:within(container), votes};
}

test.each([
  ["Claude Account / Custom", ""],["Codex / Qwen", "grep\n"],
])("search approval (%s) explains every supplied argument before the decision",(_route,prefix)=>{
  setLocale("en");
  const raw=JSON.stringify({pattern:"(?i)agenda",path:"/fixture/topic",output_mode:"files_with_matches",head_limit:100});
  const {container, card, votes}=showSearchApproval("grep",prefix+raw);
  expect(card.getByRole("heading",{name:"Search file contents?"})).toBeTruthy();
  const visible=container.cloneNode(true) as HTMLElement;
  visible.querySelectorAll("details").forEach(node=>node.remove());
  for(const text of ["(?i)agenda","/fixture/topic","Matching files","Result limit","100"])
    expect(visible.textContent).toContain(text);
  expect(visible.querySelector("pre")).toBeNull();
  expect(container.querySelector("details pre")?.textContent).toBe(raw);
  expect(votes).toEqual([]);
  fireEvent.click(card.getByRole("button",{name:"Reject"}));
  expect(votes).toEqual([false]);
});

test.each(["", "glob\n"])("shows the same localized filename search without a raw JSON wall",prefix=>{
  setLocale("ru");
  try {
    const {card,votes,container}=showSearchApproval("glob",prefix+'{"pattern":"**/*.yml","path":".goga"}');
    expect(card.getByRole("heading",{name:"Найти файлы по маске?"})).toBeTruthy();
    expect(card.getByText("**/*.yml").closest("details")).toBeNull();
    expect(container.querySelector("details")?.open).toBe(false);
    fireEvent.click(card.getByRole("button",{name:"Утвердить"}));expect(votes).toEqual([true]);
  } finally {setLocale("en");}
});

test.each([
  ["grep\n{bad",false],
  ['glob\n{"pattern":"*.js"}',false],
  ['{"pattern":"text","unknown":{"nested":true}}',false],
  ['{"pattern":"text"}',true],
] as const)("never hides an unrepresented search request from the voter", (detail,mutates)=>{
  setLocale("en");
  const {card,container}=showSearchApproval("grep",detail,mutates);
  expect(card.getByRole("heading",{name:"Approve this action?"})).toBeTruthy();
  expect(container.querySelector("pre")?.textContent).toBe(detail);
});

test("Tools names the exact unresolved call, including when the same tool was used twice", () => {
  setLocale("en");
  const toolRows = [
    { id: 1, name: "shell", state: "completed" as const, argument: "pwd" },
    { id: 2, name: "shell", state: "unknown" as const, argument: "make check" },
    { id: 3, name: "read", state: "unknown" as const, argument: "Makefile" },
  ];
  const { container, rerender } = render(<ToolActivity activity={toolRows}/>);
  const tools = container.querySelector<HTMLDetailsElement>(".assistant-tools")!;
  expect(tools.open).toBe(false);
  expect(tools.querySelector("summary")!.textContent).toContain("Unconfirmed: Bash (#2), Read (#3)");
  expect(tools.querySelector("summary")!.textContent).not.toMatch(/make check|Makefile/);
  tools.open = true;
  fireEvent(tools, new Event("toggle"));
  const calls = within(tools).getAllByRole("listitem");
  expect(calls[1].querySelector("summary")!.textContent).toContain("Bash (#2)");
  expect(calls[2].querySelector("summary")!.textContent).toContain("Read (#3)");
  const unresolved = calls[1].querySelector("details")!;
  unresolved.open = true;
  fireEvent(unresolved, new Event("toggle"));
  expect(within(unresolved).getByText("make check")).toBeTruthy();
  expect(within(unresolved).queryByText("Exit code")).toBeNull();
  rerender(<ToolActivity activity={toolRows.map(it => ({ ...it, state: "completed" }))}/>);
  expect(tools.querySelector("summary")!.textContent).toBe("Tools · 3");
});

test("local diagnostic sees a missing live background row and its recovery, without arguments or output",()=>{
  const observations:unknown[]=[];
  const report=(value:unknown)=>{observations.push(value);};
  const bg={id:"1510bdbd-592c-43cb-b1f7-fc596aae37e0",state:"running" as const};
  const activity=[{id:27,name:"shell",state:"running" as const,background:bg,argument:"CANARY_DO_NOT_TRACE"}];
  const ctx={chatId:"f00669d0-306c-45ee-90df-9549b47fe302",generation:1,messageIndex:5,report};
  const view=render(<ToolActivity activity={activity} debug={ctx}/>);
  view.rerender(<ToolActivity activity={activity} debug={ctx}/>);
  view.rerender(<ToolActivity activity={activity} debug={ctx} backgroundTasks={[{...bg,state:"completed",exitCode:0,output:"CANARY_DO_NOT_TRACE"}]}/>);
  expect(observations).toHaveLength(2);
  expect(observations[0]).toMatchObject({reason:"missing_task",state:"unknown",ordinal:1,activityId:27,jobId:bg.id});
  expect(observations[1]).toMatchObject({reason:"visible_again",state:"completed",ordinal:1,jobId:bg.id});
  expect(JSON.stringify(observations)).not.toContain("CANARY_DO_NOT_TRACE");
});
