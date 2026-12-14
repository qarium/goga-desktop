// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installHistoryWorker } from "./helpers/history-worker";
import { ProcessPromptValue } from "../src/renderer/processes/ProcessPromptValue";

beforeEach(installHistoryWorker);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("formats Markdown without changing template variables or code samples", async () => {
  const { container } = render(
    <ProcessPromptValue
      text={[
        "### Review",
        "",
        "- **Read** `{{ artifact_path }}`",
        "- *Compare* {{ channel }}",
        "",
        "```sh",
        'echo "{{ channel }}"',
        "```",
      ].join("\n")}
    />,
  );
  await screen.findByRole("heading", { name: "Review" });
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(container.querySelector("strong")?.textContent).toBe("Read");
  expect(container.querySelector("em")?.textContent).toBe("Compare");
  expect(container.querySelector("li code")?.textContent).toBe(
    "{{ artifact_path }}",
  );
  expect(container.querySelector("pre code")?.textContent).toBe(
    'echo "{{ channel }}"',
  );
  expect(container.textContent).toContain("Compare {{ channel }}");
});

it("keeps source text visible immediately and preserves ordinary line breaks", async () => {
  const value = "Collect facts from {{ current_project }}\nKeep references.";
  const { container } = render(<ProcessPromptValue text={value} />);
  expect(container.textContent).toBe(value);
  expect(screen.queryByRole("progressbar")).toBeNull();
  await waitFor(() =>
    expect(container.querySelector("p")?.textContent).toBe(value),
  );
});

it("does not instantiate HTML or load resources from a process definition", async () => {
  const { container } = render(
    <ProcessPromptValue
      text={[
        "## Review",
        "",
        '<iframe src="https://invalid.example/embed"></iframe>',
        "",
        "![preview](https://invalid.example/pic.png)",
        "",
        "[reference](https://invalid.example/manual)",
      ].join("\n")}
    />,
  );
  await screen.findByRole("heading", { name: "Review" });
  expect(container.querySelector("iframe,img,a,script,video")).toBeNull();
  expect(container.textContent).toContain("reference");
});

it("shows the unmodified value when formatting is unavailable", async () => {
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        throw Error("Unavailable");
      }
    },
  );
  const value = "**Important**\nDo not lose {{ script_name }}.";
  const { container } = render(<ProcessPromptValue text={value} />);
  await waitFor(() => expect(container.textContent).toBe(value));
  expect(container.querySelector("strong")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});
