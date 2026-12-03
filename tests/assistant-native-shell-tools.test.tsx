// @vitest-environment jsdom
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { ToolActivity } from "../src/renderer/assistant/ToolReceipt";
import { setLocale } from "../src/shared/i18n";

test("Tools displays the exact approved native Bash command and its actual exit code", () => {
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
    [read, "Read file", "Completed", "Path"],
    [glob, "Find files", "Running", "Pattern"],
    [grep, "Search workspace", "Failed", "Query"],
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
    expect(within(rows[1]).getByText("Поиск файлов")).toBeTruthy();
    expect(within(rows[1]).getByText("Шаблон")).toBeTruthy();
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
  expect(within(row).getByText("No input was recorded.")).toBeTruthy();
  expect(within(row).queryAllByText(/Tool response|UNEXPECTED PRIVATE OUTPUT|should-not-render/)).toEqual([]);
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
