// @vitest-environment jsdom
import React from "react";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
  cleanup,
  act,
} from "@testing-library/react";
import { afterAll, afterEach, beforeAll, it, expect, vi } from "vitest";
import { Settings } from "../src/renderer/Settings";
import { AssistantSettings } from "../src/renderer/assistant/AssistantSettings";
import { installHistoryWorker } from "./helpers/history-worker";
import { setLocale } from "../src/shared/i18n";
import type { AssistantConnectionInput } from "../src/shared/assistant";
// jsdom has <dialog>, but does not implement opening or closing the native modal.
const dialogPrototype = HTMLDialogElement.prototype;
const installedDialogMethods: ("showModal" | "close")[] = [];
beforeAll(() => {
  for (const method of ["showModal", "close"] as const) {
    if (typeof dialogPrototype[method] === "function") continue;
    installedDialogMethods.push(method);
    Object.defineProperty(dialogPrototype, method, {
      configurable: true, value(this: HTMLDialogElement) { this.open = method === "showModal"; },
    });
  }
});
afterAll(() => {
  for (const method of installedDialogMethods) Reflect.deleteProperty(dialogPrototype, method);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function openSettingsSection(name: "Connections" | "Accounts" | "Archive") {
  fireEvent.click(screen.getByRole("button", { name }));
}
async function providerChoice(name: string) {
  const open = await screen.findByRole<HTMLButtonElement>("button", { name: "Connect account" });
  await waitFor(() => expect(open.disabled).toBe(false));
  fireEvent.click(open);
  const picker = within(await screen.findByRole("dialog", { name: "Connect account" }));
  const button = await picker.findByRole<HTMLButtonElement>("button", { name });
  await waitFor(() => expect(button.disabled).toBe(false));
  return button;
}

it("separates connections, accounts and archives and keeps editing out of the list", async () => {
  setLocale("en");
  const row = { id: "a", name: "One", agent: "codex", envKeys: [], endpoint: "", model: "m" };
  const api = {
    listConnections: vi.fn(async () => [row]), listSavedArchives: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => []), listChatGPTModels: vi.fn(),
    saveConnection: vi.fn(), removeConnection: vi.fn(), signInChatGPTAccount: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  expect(screen.getByRole("button", { name: "Connections" }).getAttribute("aria-current")).toBe("page");
  const edit = await screen.findByRole("button", { name: "Edit One" });
  expect(screen.queryByRole("region", { name: "ChatGPT accounts" })).toBeNull();
  expect(api.listSavedArchives).not.toHaveBeenCalled();
  fireEvent.click(edit);
  expect(screen.queryByRole("button", { name: "Edit One" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Add connection" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Do not keep" } });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("button", { name: "Edit One" })).toBeTruthy();
  expect(api.saveConnection).not.toHaveBeenCalled();
  openSettingsSection("Accounts");
  expect(screen.getByRole("button", { name: "Accounts" }).getAttribute("aria-current")).toBe("page");
  expect(await screen.findByText("No accounts yet")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Edit One" })).toBeNull();
  expect(api.listSavedArchives).not.toHaveBeenCalled();
  openSettingsSection("Archive");
  expect(screen.getByRole("button", { name: "Archive" }).getAttribute("aria-current")).toBe("page");
  await waitFor(() => expect(api.listSavedArchives).toHaveBeenCalledOnce());
  expect(screen.queryByRole("region", { name: "ChatGPT accounts" })).toBeNull();
  expect(api.signInChatGPTAccount).not.toHaveBeenCalled();
  expect(api.removeConnection).not.toHaveBeenCalled();
});

it("asks before leaving a changed draft via navigation and never writes it on discard", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []), saveConnection: vi.fn(), listSavedArchives: vi.fn(async () => []),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  const name = screen.getByLabelText("Connection name");
  fireEvent.change(name, { target: { value: "Not saved" } });
  openSettingsSection("Archive");
  const dialog = screen.getByRole("dialog", { name: "Discard changes?" });
  const cancel = within(dialog).getByRole("button", { name: "Cancel" });
  const discard = within(dialog).getByRole("button", { name: "Discard" });
  expect(Array.from(dialog.querySelectorAll("footer.form-actions > button"))).toEqual([cancel, discard]);
  fireEvent.click(cancel);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(name).toHaveProperty("value", "Not saved");
  openSettingsSection("Archive");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close confirmation" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(name).toHaveProperty("value", "Not saved");
  openSettingsSection("Archive");
  expect(api.listSavedArchives).not.toHaveBeenCalled();
  fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(name).toHaveProperty("value", "Not saved");
  expect(api.listSavedArchives).not.toHaveBeenCalled();
  openSettingsSection("Archive");
  fireEvent.click(within(screen.getByRole("dialog", { name: "Discard changes?" })).getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(api.listSavedArchives).toHaveBeenCalledOnce());
  expect(screen.queryByLabelText("Connection name")).toBeNull();
  expect(api.saveConnection).not.toHaveBeenCalled();
  openSettingsSection("Connections");
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  expect(screen.getByLabelText("Connection name")).not.toHaveProperty("value", "Not saved");
});

it.each([
  ["codex", "chatgpt"], ["codex", "codex-custom"], ["claude", "claude-account"],
  ["claude", "claude-custom"], ["qwen", undefined], ["opencode", undefined],
] as const)("edits and clears additional instructions only for the chosen %s / %s connection", async (agent, auth) => {
  setLocale("en");
  const account = auth === "chatgpt" || auth === "claude-account";
  const row = {
    id: "selected", name: "Selected", agent, auth, envKeys: [],
    ...(auth === "chatgpt" ? { chatGPTAccountId: "account" } : {}),
    model: auth === "claude-account" ? "" : "fixture", endpoint: account ? "" : "https://model.example/v1",
    systemPrompt: "Keep the original tone.",
  };
  const api = {
    listConnections: vi.fn(async () => [row, { ...row, id: "other", name: "Other", systemPrompt: "Other tone." }]),
    saveConnection: vi.fn(async (value: AssistantConnectionInput) => ({ ...row, ...value })),
    listChatGPTAccounts: vi.fn(async () => [{ id: "account", label: "Work", linked: true }]),
    listChatGPTModels: vi.fn(async () => [{ id: "fixture", name: "Fixture", default: true }]),
    signInChatGPTAccount: vi.fn(), signInClaudeNativeAccount: vi.fn(),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "connected" })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  const value = "Отвечай кратко.\n  Сохраняй отступы.";
  for (const [before, after] of [[row.systemPrompt, value], [value, ""]]) {
    fireEvent.click(await screen.findByRole("button", { name: "Edit Selected" }));
    const field = screen.getByRole("textbox", { name: "Additional instructions" });
    expect(field).toHaveProperty("value", before);
    fireEvent.change(field, { target: { value: after } });
    const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save connection" });
    await waitFor(() => expect(save.disabled).toBe(false));
    fireEvent.click(save);
    await waitFor(() => expect(api.saveConnection).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "selected", systemPrompt: after }),
    ));
  }
  fireEvent.click(await screen.findByRole("button", { name: "Edit Other" }));
  expect(screen.getByRole("textbox", { name: "Additional instructions" })).toHaveProperty("value", "Other tone.");
});

it("does not ask the open chat to reload when only connection instructions change", async () => {
  setLocale("en");
  const row = { id: "a", name: "Local", agent: "qwen", endpoint: "http://127.0.0.1:1234/v1", model: "fixture", envKeys: [] };
  const api = { listConnections: vi.fn(async () => [row]), saveConnection: vi.fn(async (input: AssistantConnectionInput) => ({ ...row, ...input })) };
  vi.stubGlobal("goga", { assistant: api });
  const reload = vi.fn();
  window.addEventListener("goga-assistant-connections", reload);
  try {
    render(<AssistantSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Local" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Additional instructions" }), { target: { value: "Use French." } });
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
    expect(await screen.findByRole("button", { name: "Edit Local" })).toBeTruthy();
    expect(api.saveConnection).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("goga-assistant-connections", reload);
  }
});

it("protects a draft changed only by removing a saved environment variable", async () => {
  setLocale("en");
  const row = { id: "env", name: "Build", agent: "codex", envKeys: ["BUILD_ENV"],
    endpoint: "https://api.openai.com/v1", model: "fixture" };
  const api = { listConnections: vi.fn(async () => [row]), saveConnection: vi.fn() };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Build" }));
  const advanced = screen.getByText("Advanced");
  if (!advanced.closest("details")?.open) fireEvent.click(advanced);
  fireEvent.click(screen.getByRole("button", { name: "Remove BUILD_ENV" }));
  openSettingsSection("Accounts");
  const prompt = screen.getByRole("dialog", { name: "Discard changes?" });
  fireEvent.click(within(prompt).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("button", { name: "Remove BUILD_ENV" })).toBeNull();
  expect(screen.getByLabelText("Connection name")).toHaveProperty("value", "Build");
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it("renaming a connection keeps credentials; explicitly replacing them never echoes the stored value or probes the model", async () => {
  setLocale("en");
  const p = {
    id: "a",
    name: "Studio",
    agent: "codex",
    envKeys: ["OPENAI_API_KEY"],
    endpoint: "https://api.openai.com/v1",
    model: "test",
  };
  const api = {
    listConnections: vi.fn(async () => [p]),
    saveConnection: vi.fn(),
    checkConnection: vi.fn(),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  const secret = screen.getByLabelText("OpenAI API key") as HTMLInputElement;
  expect(secret.type).toBe("password");
  expect(secret.value).toBe("");
  fireEvent.change(screen.getByLabelText("Connection name"), {
    target: { value: "Studio 2" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenCalledWith(
      expect.objectContaining({ name: "Studio 2" }),
    ),
  );
  expect(api.saveConnection.mock.calls[0][0]).not.toHaveProperty("envPatch");
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  fireEvent.change(screen.getByLabelText("OpenAI API key"), {
    target: { value: "fixture-only" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenLastCalledWith(
      expect.objectContaining({ envPatch: { OPENAI_API_KEY: "fixture-only" } }),
    ),
  );
  expect(screen.queryByText("fixture-only")).toBeNull();
  expect(api.checkConnection).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});
it.each([
  ["claude", "claude-custom", "https://models.example.com/v1", "ANTHROPIC_API_KEY", "API key (optional)"],
  ["codex", "codex-custom", "https://models.example.com/v1", "OPENAI_API_KEY", "API key (optional)"],
  ["claude", undefined, "https://api.anthropic.com/v1", "ANTHROPIC_API_KEY", "Anthropic API key"],
  ["codex", undefined, "https://api.openai.com/v1", "OPENAI_API_KEY", "OpenAI API key"],
  ["qwen", undefined, "https://api.openai.com/v1", "OPENAI_API_KEY", "OpenAI API key"],
  ["opencode", undefined, "https://api.openai.com/v1", "OPENAI_API_KEY", "OpenAI API key"],
  ["qwen", undefined, "http://localhost:8080/v1", "OPENAI_API_KEY", "Value for OPENAI_API_KEY"],
] as const)("shows a presentation-only saved key mask for %s at %s (%s)", async (agent, auth, endpoint, keyName, fieldLabel) => {
  setLocale("en");
  const profile = { id: "fixture", name: "Fixture", agent, auth, endpoint, model: "test", envKeys: [keyName] };
  const api = {
    listConnections: vi.fn(async () => [profile]),
    saveConnection: vi.fn(async (_input: AssistantConnectionInput) => profile),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Fixture" }));
  if (endpoint.startsWith("http:")) fireEvent.click(screen.getByText("Advanced"));
  const key = screen.getByLabelText<HTMLInputElement>(fieldLabel);
  expect(key.type).toBe("password");
  expect(key.placeholder).toBe("••••••••");
  expect(key.value).toBe("");
  const description = key.getAttribute("aria-describedby");
  const hint = description ? document.getElementById(description)?.textContent : key.getAttribute("aria-description");
  expect(hint).toBe("Saved · enter a value to replace");
  fireEvent.change(key, { target: { value: "temporary-fixture" } });
  fireEvent.change(key, { target: { value: "" } });
  expect(key.placeholder).toBe("••••••••");
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Renamed" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
  const request = api.saveConnection.mock.calls[0][0];
  expect(request).not.toHaveProperty("env");
  expect(request).not.toHaveProperty("envPatch");
  expect(JSON.stringify(request)).not.toContain("••••••••");
});

it("clears a saved key mask on explicit removal, and submits removal only on Save", async () => {
  setLocale("en");
  const profile = { id: "custom", name: "Fixture", auth: "claude-custom", agent: "claude", endpoint: "https://models.example/v1", model: "test", envKeys: ["ANTHROPIC_API_KEY"] };
  const api = {
    listConnections: vi.fn(async () => [profile]),
    saveConnection: vi.fn(async (_input: AssistantConnectionInput) => ({ ...profile, envKeys: [] })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Fixture" }));
  const key = screen.getByLabelText<HTMLInputElement>("API key (optional)");
  expect(key.placeholder).toBe("••••••••");
  fireEvent.click(screen.getByRole("button", { name: "Remove saved key" }));
  expect(key.placeholder).toBe("");
  expect(key.value).toBe("");
  expect(api.saveConnection).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
  expect(api.saveConnection.mock.calls[0][0].envPatch).toEqual({ ANTHROPIC_API_KEY: null });
  fireEvent.click(await screen.findByRole("button", { name: "Edit Fixture" }));
  expect(screen.getByLabelText<HTMLInputElement>("API key (optional)").placeholder).toBe("");
});

it("edits explicit secret marks without returning or replacing saved environment values", async () => {
  setLocale("en");
  const profile = {
    id: "fixture", name: "Studio", agent: "codex", envKeys: ["OPENAI_API_KEY", "REGION"],
    endpoint: "https://api.openai.com/v1", model: "test",
  };
  const api = {
    listConnections: vi.fn(async () => [profile]),
    saveConnection: vi.fn(async (_input: AssistantConnectionInput) => profile),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  const secret = screen.getByRole("checkbox", { name: "Secret: REGION" }) as HTMLInputElement;
  expect(secret.checked).toBe(true);
  expect(screen.getByRole("textbox", { name: "Variable name" })).toHaveProperty("readOnly", true);
  expect(screen.getByLabelText("Value for REGION")).toHaveProperty("value", "");
  fireEvent.click(secret);
  const publicValue = screen.getByLabelText("Value for REGION") as HTMLInputElement;
  expect(publicValue.type).toBe("text");
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
  expect(api.saveConnection.mock.calls[0]?.[0]).toMatchObject({ secretEnvKeys: [] });
  expect(api.saveConnection.mock.calls[0]?.[0]).not.toHaveProperty("envPatch");
});
it("offers provider-specific defaults and keeps the local address opt-in", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    saveConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  expect(
    (screen.getByLabelText("Connection mode") as HTMLSelectElement)
      .selectedOptions[0]?.text,
  ).toBe("OpenAI API key");
  expect(screen.queryByPlaceholderText("http://127.0.0.1:11434/v1")).toBeNull();
  fireEvent.change(screen.getByLabelText("Connection mode"), {
    target: { value: "local" },
  });
  expect(
    (
      screen.getByPlaceholderText(
        "http://127.0.0.1:11434/v1",
      ) as HTMLInputElement
    ).value,
  ).toBe("");
  fireEvent.click(screen.getByText("Advanced"));
  fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
  fireEvent.change(screen.getByLabelText("Variable name"), {
    target: { value: "MY_FEATURE" },
  });
  const input = screen.getByLabelText("Value for MY_FEATURE");
  expect(input).toHaveProperty("type", "text");
  const secret = screen.getByRole("checkbox", { name: "Secret: MY_FEATURE" });
  expect(secret).toHaveProperty("checked", false);
  fireEvent.click(secret);
  expect(input).toHaveProperty("type", "password");
  fireEvent.change(input, { target: { value: "enabled" } });
  fireEvent.click(screen.getByRole("button", { name: "Show" }));
  expect(input).toHaveProperty("type", "text");
  fireEvent.click(screen.getByRole("button", { name: "Remove MY_FEATURE" }));
  expect(screen.queryByLabelText("Value for MY_FEATURE")).toBeNull();
});
it("reads formatted archives only in settings and clears an archive only after confirmation", async () => {
  setLocale("en");
  installHistoryWorker();
  const api = {
    listConnections: vi.fn(async () => []),
    listSavedArchives: vi.fn(async () => [
      { id: "retired", ownerLabel: "Workspace A", label: "Retired", generation: 7 },
    ]),
    readSavedArchive: vi.fn(async () => ({
      handle: "read-only",
      generation: 7,
      messages: [
        { role: "user", text: "Earlier **question**" },
        { role: "assistant", text: "## Archived answer" },
      ],
    })),
    clearSavedArchive: vi.fn(async () => {}),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  expect(api.listSavedArchives).not.toHaveBeenCalled();
  openSettingsSection("Archive");
  fireEvent.click(await screen.findByRole("button", { name: "Workspace A · Retired" }));
  const answer = await screen.findByRole("heading", { name: "Archived answer" });
  await waitFor(() =>
    expect(screen.getByText("question").closest("strong")).not.toBeNull(),
  );
  expect(answer.closest("article")?.querySelector("button,summary")).toBeNull();
  expect(api.readSavedArchive).toHaveBeenCalledExactlyOnceWith("retired");
  fireEvent.click(
    screen.getByRole("button", {
      name: "Clear archived conversation for Workspace A · Retired?",
    }),
  );
  expect(api.clearSavedArchive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Clear conversation" }));
  await waitFor(() =>
    expect(api.clearSavedArchive).toHaveBeenCalledExactlyOnceWith("retired", 7),
  );
  expect(api.send).not.toHaveBeenCalled();
});

it("shows different connection requirements per agent and does not present an unusable Cursor form", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    saveConnection: vi.fn(),
    importPrivateClaude: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  const select = screen.getByLabelText("Agent");
  fireEvent.change(select, { target: { value: "claude" } });
  expect(screen.getByText("Claude component")).toBeTruthy();
  expect(screen.getByRole("button", { name: /Import Claude/ })).toBeTruthy();
  expect(screen.getByLabelText("Anthropic API key")).toHaveProperty(
    "type",
    "password",
  );
  fireEvent.change(select, { target: { value: "qwen" } });
  expect(
    (screen.getByLabelText("Connection mode") as HTMLSelectElement).value,
  ).toBe("local");
  expect(screen.getByLabelText("Model service URL")).toHaveProperty(
    "value",
    "",
  );
  expect(screen.getByText(/Chat Completions/)).toBeTruthy();
  expect(screen.getByText("Advanced").closest("details")).toHaveProperty(
    "open",
    false,
  );
  fireEvent.change(select, { target: { value: "opencode" } });
  expect(screen.getByText(/Chat Completions/)).toBeTruthy();
  fireEvent.change(select, { target: { value: "cursor" } });
  expect(screen.getByText("Unavailable in this build")).toBeTruthy();
  expect(screen.queryByLabelText("Connection mode")).toBeNull();
  expect(screen.queryByRole("button", { name: "Save connection" })).toBeNull();
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it("installs Claude only by an explicit click, shows download progress, and uses the cancellation result", async () => {
  setLocale("en");
  let phase: "missing" | "downloading" | "cancelled" = "missing";
  let finish!: (result: "installed" | "cancelled") => void;
  const completion = new Promise<"installed" | "cancelled">((resolve) => {
    finish = resolve;
  });
  const api = {
    listConnections: vi.fn(async () => []),
    saveConnection: vi.fn(),
    importPrivateClaude: vi.fn(),
    privateClaudeRuntimeStatus: vi.fn(async () => ({
      state: phase,
      ...(phase === "downloading" && { downloadedBytes: 40, totalBytes: 200 }),
    })),
    installPrivateClaude: vi.fn(() => {
      phase = "downloading";
      return completion;
    }),
    cancelPrivateClaudeInstall: vi.fn(async () => {}),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
  const button = await screen.findByRole("button", { name: "Install component" });
  expect(screen.getByText(/Source: Claude Agent ACP on GitHub.*203 MB/)).toBeTruthy();
  expect(api.installPrivateClaude).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: /Import Claude/ })).toBeNull();
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => {
    const progress = screen.getByRole("progressbar", { name: "Claude component download" });
    expect(progress).toHaveProperty("value", 40);
    expect(progress).toHaveProperty("max", 200);
  });
  expect(api.installPrivateClaude).toHaveBeenCalledOnce();
  const cancel = screen.getByRole("button", { name: "Cancel installation" });
  fireEvent.click(cancel);
  expect(api.cancelPrivateClaudeInstall).toHaveBeenCalledOnce();
  expect(cancel).toHaveProperty("disabled", true);
  expect(screen.queryByText("Installation cancelled.")).toBeNull();
  phase = "cancelled";
  finish("cancelled");
  expect(await screen.findByText("Installation cancelled.")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Install component" })).toBeTruthy();
  expect(api.importPrivateClaude).not.toHaveBeenCalled();
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it("observes ongoing and installed Claude components when revisiting the connection form", async () => {
  setLocale("en");
  let phase: "verifying" | "installing" | "installed" = "verifying";
  const api = {
    listConnections: vi.fn(async () => []),
    saveConnection: vi.fn(),
    privateClaudeRuntimeStatus: vi.fn(async () => ({ state: phase })),
    installPrivateClaude: vi.fn(),
    cancelPrivateClaudeInstall: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  const agent = screen.getByLabelText("Agent");
  fireEvent.change(agent, { target: { value: "claude" } });
  expect(await screen.findByText("Verifying the downloaded component…")).toBeTruthy();
  fireEvent.change(agent, { target: { value: "qwen" } });
  expect(screen.queryByText("Verifying the downloaded component…")).toBeNull();
  expect(api.cancelPrivateClaudeInstall).not.toHaveBeenCalled();
  phase = "installing";
  fireEvent.change(agent, { target: { value: "claude" } });
  expect(await screen.findByText("Installing the verified component…")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Cancel installation" })).toBeNull();
  phase = "installed";
  expect(await screen.findByText(/Claude component installed/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Install component" })).toBeNull();
  expect(api.installPrivateClaude).not.toHaveBeenCalled();
});

it("explains when the Claude installer is unavailable and does not offer a folder or start a download", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    importPrivateClaude: vi.fn(),
    privateClaudeRuntimeStatus: vi.fn(async () => ({ state: "unsupported" })),
    installPrivateClaude: vi.fn(),
    cancelPrivateClaudeInstall: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
  expect(await screen.findByText("Installation requires macOS on Apple Silicon.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Install component" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Import Claude/ })).toBeNull();
  expect(api.installPrivateClaude).not.toHaveBeenCalled();
});

it("reports a Claude setup failure without exposing the underlying error and retries only by request", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    privateClaudeRuntimeStatus: vi.fn(async () => ({ state: "missing" })),
    installPrivateClaude: vi.fn(async () => "installed")
      .mockRejectedValueOnce(Error("private upstream error")),
    cancelPrivateClaudeInstall: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
  fireEvent.click(await screen.findByRole("button", { name: "Install component" }));
  const error = await screen.findByRole("alert");
  expect(error.textContent).toBe("Could not install the Claude component. Try again.");
  expect(screen.queryByText("private upstream error")).toBeNull();
  expect(api.installPrivateClaude).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Retry installation" }));
  expect(await screen.findByText(/Claude component installed/)).toBeTruthy();
  expect(api.installPrivateClaude).toHaveBeenCalledTimes(2);
});

it("shows the adapter test result in the selected connection row only", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => [
      {
        id: "a",
        name: "Alpha",
        agent: "codex",
        envKeys: [],
        endpoint: "https://api.openai.com/v1",
        model: "demo",
      },
      {
        id: "b",
        name: "Beta",
        agent: "qwen",
        envKeys: [],
        endpoint: "http://127.0.0.1:1234/v1",
        model: "demo",
      },
    ]),
    checkConnection: vi.fn(async () => ({
      available: true,
      message: "Adapter protocol ready",
    })),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  const row = (await screen.findByText("Alpha")).closest("article");
  expect(row).not.toBeNull();
  const { within } = await import("@testing-library/react");
  expect(within(row!).queryByRole("button", { name: "Check adapter" })).toBeNull();
  fireEvent.click(within(row!).getByRole("button", { name: "Actions for Alpha" }));
  fireEvent.click(screen.getByRole("button", { name: "Check adapter" }));
  expect(await within(row!).findByText("Adapter protocol ready")).toBeTruthy();
  expect(api.checkConnection).toHaveBeenCalledWith("a");
  expect(api.send).not.toHaveBeenCalled();
});

it("removes only the chosen connection, with confirmation, without signing out its account", async () => {
  setLocale("en");
  const rows = ["A", "B"].map(id => ({
    id, name: "Team " + id, agent: "codex", auth: "chatgpt", endpoint: "", model: "M",
    chatGPTAccountId: "shared", chatGPTLinked: true, envKeys: [],
  }));
  const api = {
    listConnections: vi.fn(async () => rows), removeConnection: vi.fn(async () => undefined),
    signOutChatGPTAccount: vi.fn(), checkConnection: vi.fn(), saveConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  const actions = await screen.findByRole("button", { name: "Actions for Team A" });
  const ask = () => {
    fireEvent.click(actions);
    fireEvent.click(screen.getByRole("button", { name: "Remove connection" }));
    return within(screen.getByRole("dialog", { name: "Remove connection" }));
  };
  fireEvent.click(ask().getByRole("button", { name: "Cancel" }));
  expect(api.removeConnection).not.toHaveBeenCalled();
  const confirm = ask();
  expect(confirm.getByText("Team A")).toBeTruthy();
  fireEvent.click(confirm.getByRole("button", { name: "Remove connection" }));
  await waitFor(() => expect(screen.queryByRole("article", { name: "Team A" })).toBeNull());
  expect(screen.getByRole("article", { name: "Team B" })).toBeTruthy();
  expect(api.removeConnection).toHaveBeenCalledExactlyOnceWith("A");
  expect(api.signOutChatGPTAccount).not.toHaveBeenCalled();
  expect(api.checkConnection).not.toHaveBeenCalled();
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it("connects a ChatGPT account independently and saves the selected account and model for Codex", async () => {
  setLocale("en");
  const work = { id: "account-work", label: "Work account", linked: true };
  const api = {
    listConnections: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => []),
    signInChatGPTAccount: vi.fn(async () => work),
    listChatGPTModels: vi.fn(async () => [
      { id: "work-model", name: "Work model" },
    ]),
    saveConnection: vi.fn(async (input) => ({
      ...input,
      id: "saved",
      envKeys: [],
    })),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  expect(screen.queryByText(/macOS may ask for Keychain access/)).toBeNull();
  expect(screen.queryByLabelText("Remember authorization")).toBeNull();
  openSettingsSection("Accounts");
  const connect = await providerChoice("Connect ChatGPT");
  await waitFor(() => expect(connect).toHaveProperty("disabled", false));
  fireEvent.click(connect);
  await screen.findByText("Work account");
  expect(api.saveConnection).not.toHaveBeenCalled();
  expect(api.listChatGPTModels).not.toHaveBeenCalled();
  openSettingsSection("Connections");
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  expect(screen.getByLabelText("Connection mode")).toHaveProperty(
    "value",
    "chatgpt",
  );
  expect(screen.queryByLabelText("Model service URL")).toBeNull();
  expect(screen.queryByLabelText("OpenAI API key")).toBeNull();
  const save = screen.getByRole("button", { name: "Save connection" });
  expect(save).toHaveProperty("disabled", true);
  await screen.findByRole("option", { name: "Work model" });
  expect(screen.getByLabelText("ChatGPT account")).toHaveProperty(
    "value",
    work.id,
  );
  expect(screen.getByLabelText("Model")).toHaveProperty("disabled", false);
  expect(api.listChatGPTModels).toHaveBeenCalledExactlyOnceWith(work.id);
  expect(save).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByLabelText("Model"), {
    target: { value: "work-model" },
  });
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
      name: "Codex",
      agent: "codex",
      auth: "chatgpt",
      chatGPTAccountId: work.id,
      endpoint: "",
      model: "work-model",
    }),
  );
  expect(api.signInChatGPTAccount).toHaveBeenCalledOnce();
  expect(api.send).not.toHaveBeenCalled();
});

it("fills the only linked account when sign-in finishes with a new connection form open", async () => {
  setLocale("en");
  const account = { id: "sole", label: "Sole account", linked: true };
  const api = {
    listConnections: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => [
      { id: "signed-out", label: "Old account", linked: false },
    ]),
    signInChatGPTAccount: vi.fn(async () => account),
    listChatGPTModels: vi.fn(async () => [{ id: "new", name: "New model" }]),
    saveConnection: vi.fn(),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "My draft" } });
  expect(screen.getByLabelText("Model")).toHaveProperty("disabled", true);
  const connect = screen.getByRole("button", { name: "Connect account" });
  await waitFor(() => expect(connect).toHaveProperty("disabled", false));
  fireEvent.click(connect);
  await screen.findByRole("option", { name: "New model" });
  expect(screen.getByLabelText("ChatGPT account")).toHaveProperty(
    "value",
    "sole",
  );
  expect(screen.getByLabelText("Model")).toHaveProperty("disabled", false);
  expect(screen.getByLabelText("Connection name")).toHaveProperty("value", "My draft");
  expect(api.listChatGPTModels).toHaveBeenCalledExactlyOnceWith("sole");
  expect(api.saveConnection).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it("does not preselect an account or load models when several ChatGPT accounts are linked", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => [
      { id: "first", label: "First account", linked: true },
      { id: "second", label: "Second account", linked: true },
    ]),
    signInChatGPTAccount: vi.fn(),
    listChatGPTModels: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  await screen.findByRole("option", { name: "Second account" });
  expect(screen.getByLabelText("ChatGPT account")).toHaveProperty("value", "");
  expect(screen.getByLabelText("Model")).toHaveProperty("disabled", true);
  expect(api.listChatGPTModels).not.toHaveBeenCalled();
});

it("ignores an out-of-order catalog from a different account and clears the previous model on switch", async () => {
  setLocale("en");
  const saved = {
    id: "known",
    name: "Codex",
    agent: "codex",
    auth: "chatgpt",
    endpoint: "",
    model: "retired",
    envKeys: [],
    chatGPTAccountId: "a",
  };
  let resolveB: (models: { id: string; name: string }[]) => void = () => {};
  const api = {
    listConnections: vi.fn(async () => [saved]),
    listChatGPTAccounts: vi.fn(async () => [
      { id: "a", label: "Account A", linked: true },
      { id: "b", label: "Account B", linked: true },
    ]),
    signInChatGPTAccount: vi.fn(),
    listChatGPTModels: vi.fn((id: string) =>
      id === "a"
        ? Promise.resolve([{ id: "model-a", name: "Model A" }])
        : new Promise((resolve) => {
            resolveB = resolve;
          }),
    ),
    saveConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  await screen.findByRole("option", { name: "Model A" });
  expect(screen.getByText(/retired is no longer available/)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Save connection" }),
  ).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByLabelText("Model"), {
    target: { value: "model-a" },
  });
  const account = screen.getByLabelText("ChatGPT account");
  fireEvent.change(account, { target: { value: "b" } });
  await waitFor(() => expect(api.listChatGPTModels).toHaveBeenCalledWith("b"));
  fireEvent.change(account, { target: { value: "a" } });
  await screen.findByRole("option", { name: "Model A" });
  resolveB([{ id: "model-b", name: "Model B" }]);
  await waitFor(() =>
    expect(screen.getByLabelText("Model")).toHaveProperty("value", ""),
  );
  expect(screen.queryByRole("option", { name: "Model B" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "Save connection" }),
  ).toHaveProperty("disabled", true);
});

it("retries a catalog error without losing the selected account or starting a turn", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => [
      { id: "a", linked: true, label: "Account A" },
    ]),
    signInChatGPTAccount: vi.fn(),
    listChatGPTModels: vi
      .fn()
      .mockRejectedValueOnce(
        Error(
          "Error invoking remote method 'goga:assistant-chatgpt-models': ChatGPTSignInError: Please retry",
        ),
      )
      .mockResolvedValueOnce([{ id: "model-a", name: "Model A" }]),
    saveConnection: vi.fn(),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  await screen.findByRole("option", { name: "Account A" });
  const account = screen.getByLabelText("ChatGPT account");
  fireEvent.change(account, { target: { value: "a" } });
  expect((await screen.findByRole("alert")).textContent).toBe("Please retry");
  expect(screen.getByLabelText("Model")).toHaveProperty("disabled", true);
  fireEvent.click(screen.getByRole("button", { name: "Retry loading models" }));
  await screen.findByRole("option", { name: "Model A" });
  expect(account).toHaveProperty("value", "a");
  expect(screen.getByLabelText("Model")).toHaveProperty("value", "");
  expect(api.listChatGPTModels.mock.calls).toEqual([["a"], ["a"]]);
  expect(api.saveConnection).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it("can reauthorize the same account from a catalogue failure without changing the draft", async () => {
  setLocale("en");
  const account = { id: "a", linked: true, label: "Account A" };
  const api = {
    listConnections: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => [account]),
    signInChatGPTAccount: vi.fn(async () => account),
    listChatGPTModels: vi
      .fn()
      .mockRejectedValueOnce(Error("Authorization expired"))
      .mockResolvedValueOnce([{ id: "model-a", name: "Model A" }]),
    saveConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  await screen.findByRole("option", { name: "Account A" });
  fireEvent.change(screen.getByLabelText("Connection name"), {
    target: { value: "My draft" },
  });
  fireEvent.change(screen.getByLabelText("ChatGPT account"), {
    target: { value: "a" },
  });
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Authorization expired",
  );
  expect(api.signInChatGPTAccount).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
  await screen.findByRole("option", { name: "Model A" });
  expect(api.signInChatGPTAccount).toHaveBeenCalledExactlyOnceWith("a");
  expect(screen.getByLabelText("Connection name")).toHaveProperty(
    "value",
    "My draft",
  );
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it("cancels browser sign-in without creating a connection or losing a settings draft", async () => {
  setLocale("en");
  let cancel: (error: Error) => void = () => {};
  const api = {
    listConnections: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => []),
    listChatGPTModels: vi.fn(),
    saveConnection: vi.fn(),
    signInChatGPTAccount: vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          cancel = reject;
        }),
    ),
    cancelChatGPTAccountSignIn: vi.fn(async () =>
      cancel(Error("Sign-in cancelled.")),
    ),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Connection name"), {
    target: { value: "Draft Codex" },
  });
  const connect = screen.getByRole("button", { name: "Connect account" });
  await waitFor(() => expect(connect).toHaveProperty("disabled", false));
  fireEvent.click(connect);
  expect(api.signInChatGPTAccount).toHaveBeenCalledOnce();
  expect(screen.getByText(/macOS may ask for Keychain access/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Cancel sign-in" }));
  await waitFor(() =>
    expect(api.cancelChatGPTAccountSignIn).toHaveBeenCalledOnce(),
  );
  expect(
    await screen.findByRole("button", { name: "Connect account" }),
  ).toHaveProperty("disabled", false);
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Sign-in cancelled.",
  );
  expect(screen.queryByText(/macOS may ask for Keychain access/)).toBeNull();
  expect(screen.getByLabelText("Connection name")).toHaveProperty(
    "value",
    "Draft Codex",
  );
  expect(api.saveConnection).not.toHaveBeenCalled();
  expect(api.listChatGPTModels).not.toHaveBeenCalled();
});

it("disconnects an account only on explicit sign-out and keeps the profile available", async () => {
  setLocale("en");
  const accounts = [{ id: "a", label: "Account A", linked: true }];
  const row = {
    id: "p",
    name: "Team Codex",
    agent: "codex",
    auth: "chatgpt",
    endpoint: "",
    model: "model-a",
    envKeys: [],
    chatGPTAccountId: "a",
    chatGPTLinked: true,
  };
  const api = {
    listConnections: vi.fn(async () => [row]),
    listChatGPTAccounts: vi.fn(async () => accounts),
    listChatGPTModels: vi.fn(async () => []),
    signInChatGPTAccount: vi.fn(async () => accounts[0]),
    signOutChatGPTAccount: vi.fn(async () => ({ remoteRevoked: false })),
    removeConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  fireEvent.click(await screen.findByRole("button", { name: "Sign out…" }));
  expect(api.signOutChatGPTAccount).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  expect(
    await screen.findByText(/could not confirm external revocation/),
  ).toBeTruthy();
  openSettingsSection("Connections");
  expect(await screen.findByRole("button", { name: "Edit Team Codex" })).toBeTruthy();
  openSettingsSection("Accounts");
  expect(api.removeConnection).not.toHaveBeenCalled();
  expect(api.signOutChatGPTAccount).toHaveBeenCalledExactlyOnceWith("a");
  fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
  await waitFor(() =>
    expect(api.signInChatGPTAccount).toHaveBeenCalledExactlyOnceWith("a"),
  );
});

it("keeps recovery available while editing and restores the account without a new sign-in", async () => {
  setLocale("en");
  const row = {
    id: "remembered-after-unlock",
    name: "Saved work account",
    agent: "codex",
    auth: "chatgpt",
    endpoint: "",
    model: "",
    envKeys: [],
  };
  const api = {
    listConnections: vi.fn(async () => []),
    savedConnectionsLocked: vi.fn(async () => true),
    unlockSavedConnections: vi
      .fn()
      .mockRejectedValueOnce(Error("Not granted"))
      .mockResolvedValueOnce([row]),
    listChatGPTAccounts: vi.fn(async () => [
      { id: "remembered", label: "Saved account label", linked: true },
    ]),
    listChatGPTModels: vi.fn(async () => []),
    signInChatGPTAccount: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  const refresh = vi.fn();
  window.addEventListener("goga-assistant-connections", refresh);
  try {
    render(<AssistantSettings />);
    const unlock = await screen.findByRole("button", {
      name: "Retry Keychain access",
    });
    const notice = screen.getByText(
      "Goga needs access to macOS Keychain to open your saved connections.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
    const connect = screen.getByRole("button", { name: "Connect account" });
    expect(connect).toHaveProperty("disabled", true);
    expect(connect.getAttribute("aria-describedby")).toBe(notice.id);
    expect(screen.getByLabelText("Connection mode")).toBeTruthy();
    expect(unlock.isConnected).toBe(true);
    expect(api.unlockSavedConnections).not.toHaveBeenCalled();
    expect(api.listChatGPTAccounts).not.toHaveBeenCalled();
    fireEvent.click(unlock);
    expect(await screen.findByText("Not granted")).toBeTruthy();
    expect(refresh).not.toHaveBeenCalled();
    expect(api.listChatGPTAccounts).not.toHaveBeenCalled();
    fireEvent.click(unlock);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry Keychain access" })).toBeNull());
    expect(
      screen.queryByRole("button", { name: "Retry Keychain access" }),
    ).toBeNull();
    expect(refresh).toHaveBeenCalledOnce();
    expect(await screen.findByRole("option", { name: "Saved account label" })).toBeTruthy();
    // Listing accounts and binding the sole linked account to the draft are separate updates.
    expect(await screen.findByRole("button", { name: "Connect another account" })).toHaveProperty("disabled", false);
    expect(screen.getByLabelText("Connection mode")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Edit Saved work account" })).toBeTruthy();
    expect(api.listChatGPTAccounts).toHaveBeenCalledOnce();
    expect(api.signInChatGPTAccount).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("goga-assistant-connections", refresh);
  }
});

it("adds a distinct Codex custom server mode without key or ChatGPT authorization", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    saveConnection: vi.fn(async () => ({
      id: "custom",
      name: "Custom Codex",
      agent: "codex",
      auth: "codex-custom",
      endpoint: "https://models.example.com/v1",
      model: "code-model",
      envKeys: [],
    })),
    listChatGPTAccounts: vi.fn(async () => []),
    listChatGPTModels: vi.fn(),
    signInChatGPTAccount: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  const modes = screen.getByLabelText("Connection mode");
  expect(modes).toHaveProperty("value", "chatgpt");
  fireEvent.change(modes, { target: { value: "codex-custom" } });
  expect(screen.getByRole("option", { name: "Custom server" })).toBeTruthy();
  expect(screen.queryByLabelText("Remember authorization")).toBeNull();
  const url = screen.getByLabelText("Model service URL");
  expect(url).toHaveProperty("value", "");
  expect(url).toHaveProperty("required", true);
  expect(screen.getByLabelText("Model")).toHaveProperty("required", true);
  const key = screen.getByLabelText("API key (optional)");
  expect(key).toHaveProperty("type", "password");
  expect(key).toHaveProperty("required", false);
  expect(screen.getByText(/OpenAI Responses API/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Connection name"), {
    target: { value: "Custom Codex" },
  });
  fireEvent.change(screen.getByLabelText("Model"), {
    target: { value: "code-model" },
  });
  fireEvent.change(url, { target: { value: "http://models.example.com/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/HTTPS/);
  expect(api.saveConnection).not.toHaveBeenCalled();
  fireEvent.change(url, { target: { value: "https://models.example.com/v1" } });
  fireEvent.change(key, { target: { value: "cleared-before-saving" } });
  fireEvent.change(key, { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
      name: "Custom Codex",
      agent: "codex",
      auth: "codex-custom",
      endpoint: "https://models.example.com/v1",
      model: "code-model",
    }),
  );
  const item = within(await screen.findByRole("article", { name: "Custom Codex" }));
  expect(item.getByText("Codex · code-model")).toBeTruthy();
  expect(item.getByText("Custom server")).toBeTruthy();
  expect(api.signInChatGPTAccount).not.toHaveBeenCalled();
});

it("only offers custom servers to Codex and Claude Code and does not keep Codex keys when switching modes", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    saveConnection: vi.fn(),
    listChatGPTAccounts: vi.fn(async () => []),
    listChatGPTModels: vi.fn(),
    signInChatGPTAccount: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  const modes = screen.getByLabelText("Connection mode");
  fireEvent.change(modes, { target: { value: "codex-custom" } });
  fireEvent.change(screen.getByLabelText("Model service URL"), {
    target: { value: "https://models.example.com/v1" },
  });
  fireEvent.change(screen.getByLabelText("API key (optional)"), {
    target: { value: "fixture-for-custom-only" },
  });
  fireEvent.change(modes, { target: { value: "api" } });
  expect(screen.getByLabelText("OpenAI API key")).toHaveProperty("value", "");
  fireEvent.change(modes, { target: { value: "chatgpt" } });
  expect(screen.queryByLabelText("Model service URL")).toBeNull();
  expect(screen.queryByLabelText("API key (optional)")).toBeNull();
  fireEvent.change(modes, { target: { value: "codex-custom" } });
  expect(screen.getByLabelText("Model service URL")).toHaveProperty(
    "value",
    "",
  );
  expect(screen.getByLabelText("API key (optional)")).toHaveProperty(
    "value",
    "",
  );

  for (const agent of ["cursor", "qwen", "opencode"]) {
    fireEvent.change(screen.getByLabelText("Agent"), {
      target: { value: agent },
    });
    expect(screen.queryByRole("option", { name: "Custom server" })).toBeNull();
  }
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it("adds a Claude Code custom HTTPS server without requiring an API key", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    saveConnection: vi.fn(async (profile) => ({...profile, id: "claude-custom-profile", envKeys: []})),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
  expect(screen.getByRole("option", { name: "Custom server" })).toHaveProperty("value", "claude-custom");
  fireEvent.change(screen.getByLabelText("Connection mode"), { target: { value: "claude-custom" } });
  expect(screen.getByLabelText("Authentication method")).toHaveProperty("value", "api-key");
  expect(screen.getByText(/Anthropic Messages API/)).toBeTruthy();
  expect(screen.queryByText(/OpenAI Responses API/)).toBeNull();
  expect(screen.getByLabelText("API key (optional)")).toHaveProperty("required", false);
  expect(screen.getByLabelText("API key (optional)")).toHaveProperty("type", "password");
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Custom Claude" } });
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "lab/claude-model" } });
  const url = screen.getByLabelText("Model service URL");
  fireEvent.change(url, { target: { value: "http://models.example.com/team/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  expect((await screen.findByRole("alert")).textContent).toMatch(/HTTPS/);
  expect(api.saveConnection).not.toHaveBeenCalled();
  fireEvent.change(url, { target: { value: "https://models.example.com/team/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
      name: "Custom Claude",
      agent: "claude",
      auth: "claude-custom",
      endpoint: "https://models.example.com/team/v1",
      model: "lab/claude-model",
    }),
  );
  const item = within(await screen.findByRole("article", { name: "Custom Claude" }));
  expect(item.getByText("Claude Code · lab/claude-model")).toBeTruthy();
  expect(item.getByText("Custom server")).toBeTruthy();
});

it.each([
  [
    "en", "ChatGPT accounts", "Connect ChatGPT",
    "Claude Code accounts", "Connect Claude",
  ],
  [
    "ru", "Аккаунты ChatGPT", "Подключить ChatGPT",
    "Аккаунты Claude Code", "Подключить Claude",
  ],
] as const)(
  "uses one localized account picker in %s, outside the connection list",
  async (locale, chatGPT, connectChatGPT, claude, connectClaude) => {
    setLocale(locale);
    vi.stubGlobal("goga", {
      assistant: {
        listConnections: vi.fn(async () => []),
        listChatGPTAccounts: vi.fn(async () => [{ id: "work", label: "Work", linked: true }]),
        signInChatGPTAccount: vi.fn(),
        listChatGPTModels: vi.fn(),
        claudeNativeAccountStatus: vi.fn(async () => ({ state: "connected" })),
        listClaudeNativeAccounts: vi.fn(async () => [{ id: personalClaudeFixture, state: "connected" }]),
        signInClaudeNativeAccount: vi.fn(),
      },
    });
    render(<AssistantSettings />);
    expect(screen.queryByRole("region", { name: chatGPT })).toBeNull();
    const tab = locale === "en" ? "Accounts" : "Аккаунты";
    const connect = locale === "en" ? "Connect account" : "Подключить аккаунт";
    fireEvent.click(screen.getByRole("button", { name: tab }));
    for (const [provider, action] of [[chatGPT, connectChatGPT], [claude, connectClaude]]) {
      const card = await screen.findByRole("region", { name: provider });
      const row = within(await within(card).findByRole("listitem"));
      expect(await row.findByText(locale === "en" ? "Connected" : "Подключён", { exact: true })).toBeTruthy();
      expect(within(card).queryByRole("button", { name: action })).toBeNull();
    }
    fireEvent.click(screen.getByRole("button", { name: connect }));
    const picker = within(screen.getByRole("dialog", { name: connect }));
    for (const action of [connectChatGPT, connectClaude]) {
      expect(await picker.findByRole("button", { name: action })).toBeTruthy();
    }
  },
);

it("keeps ChatGPT and Claude sign-out actions on the account rows with an explicit confirmation dialog", async () => {
  setLocale("en");
  const signOutClaudeNativeAccount = vi.fn();
  vi.stubGlobal("goga", {
    assistant: {
      listConnections: vi.fn(async () => []),
      listChatGPTAccounts: vi.fn(async () => [
        { id: "example", label: "Test account", linked: true },
      ]),
      signInChatGPTAccount: vi.fn(),
      listChatGPTModels: vi.fn(),
      signOutChatGPTAccount: vi.fn(),
      claudeNativeAccountStatus: vi.fn(async () => ({ state: "connected" })),
      signOutClaudeNativeAccount,
    },
  });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const chatGPT = within(
    screen.getByRole("region", { name: "ChatGPT accounts" }),
  );
  const claude = within(
    screen.getByRole("region", { name: "Claude Code account" }),
  );
  const chatGPTRow = within(await chatGPT.findByRole("listitem"));
  const claudeRow = within(await claude.findByRole("listitem"));
  expect(chatGPTRow.getByText("Connected")).toBeTruthy();
  expect(claudeRow.getByText("Claude Code account 1")).toBeTruthy();
  expect(claudeRow.getByRole("status").textContent).toBe("Connected");
  expect(
    chatGPTRow
      .getByRole("button", { name: "Sign out…" })
      .classList.contains("quiet"),
  ).toBe(true);
  const claudeSignOut = claudeRow.getByRole("button", {
    name: "Sign out of Claude Code…",
  });
  expect(claudeSignOut.classList.contains("quiet")).toBe(true);
  fireEvent.click(claudeSignOut);
  expect(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out of Claude Code" }),
  ).toBeTruthy();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  expect(
    claudeRow.getByRole("button", { name: "Sign out of Claude Code…" }),
  ).toBeTruthy();
  expect(signOutClaudeNativeAccount).not.toHaveBeenCalled();
});

it("signs in through the native Claude Code action and restores status when settings reopen", async () => {
  setLocale("en");
  let connected = false;
  let finishSignIn!: () => void;
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({
      state: connected ? "connected" : "signed-out",
    })),
    signInClaudeNativeAccount: vi.fn(() => new Promise((resolve) => {
      finishSignIn = () => { connected = true; resolve({ state: "connected" }); };
    })),
    cancelClaudeNativeAccountSignIn: vi.fn(async () => ({ state: "signed-out" })),
    signOutClaudeNativeAccount: vi.fn(async () => {
      connected = false;
      return { state: "signed-out" };
    }),
    saveConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  const first = render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const card = within(await screen.findByRole("region", { name: "Claude Code account" }));
  const signIn = await providerChoice("Sign in to Claude Code");
  fireEvent.click(signIn);
  fireEvent.click(signIn);
  expect(api.signInClaudeNativeAccount).toHaveBeenCalledExactlyOnceWith();
  expect(await card.findByText("Finish signing in through Claude Code in your browser.")).toBeTruthy();
  finishSignIn();
  await card.findByText("Connected");
  expect(api.saveConnection).not.toHaveBeenCalled();
  first.unmount();
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const reopened = within(await screen.findByRole("region", { name: "Claude Code account" }));
  await reopened.findByText("Connected");
  expect(api.claudeNativeAccountStatus).toHaveBeenCalledTimes(2);
  expect(api.signInClaudeNativeAccount).toHaveBeenCalledTimes(1);
  fireEvent.click(reopened.getByRole("button", { name: "Sign out of Claude Code…" }));
  expect(api.signOutClaudeNativeAccount).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out of Claude Code" }));
  expect(api.signOutClaudeNativeAccount).toHaveBeenCalledExactlyOnceWith();
  expect(await reopened.findByText("Signed out")).toBeTruthy();
});

it("does not display a late Claude browser result after cancelling sign-in", async () => {
  setLocale("en");
  let finishSignIn!: () => void;
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    signInClaudeNativeAccount: vi.fn(() => new Promise((resolve) => {
      finishSignIn = () => resolve({ state: "connected" });
    })),
    cancelClaudeNativeAccountSignIn: vi.fn(async () => ({ state: "signed-out" })),
    signOutClaudeNativeAccount: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const card = within(await screen.findByRole("region", { name: "Claude Code account" }));
  fireEvent.click(await providerChoice("Sign in to Claude Code"));
  fireEvent.click(await card.findByRole("button", { name: "Cancel Claude Code sign-in" }));
  expect(api.cancelClaudeNativeAccountSignIn).toHaveBeenCalledExactlyOnceWith();
  await card.findByText("Signed out");
  finishSignIn();
  await waitFor(() => expect(card.getByText("Signed out")).toBeTruthy());
  expect(card.queryByText("Connected")).toBeNull();
  expect(api.signOutClaudeNativeAccount).not.toHaveBeenCalled();
});

it("offers one standalone upgrade when an older Claude component is installed", async () => {
  setLocale("en");
  let upgraded = false;
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: upgraded ? "signed-out" : "runtime-required" })),
    privateClaudeRuntimeStatus: vi.fn(async () => ({ state: "installed" })),
    signInClaudeNativeAccount: vi.fn(),
    installPrivateClaude: vi.fn(async () => { upgraded = true; return "installed"; }),
    cancelPrivateClaudeInstall: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const card = within(await screen.findByRole("region", { name: "Claude Code account" }));
  expect(card.queryByRole("button", { name: "Sign in to Claude Code" })).toBeNull();
  fireEvent.click(await card.findByRole("button", { name: "Install standalone component" }));
  expect(api.installPrivateClaude).toHaveBeenCalledExactlyOnceWith();
  await providerChoice("Sign in to Claude Code");
  expect(api.claudeNativeAccountStatus).toHaveBeenCalledTimes(2);
  expect(api.signInClaudeNativeAccount).not.toHaveBeenCalled();
});

it("never carries a Z.AI URL, API key or environment into a native Claude Code connection", async () => {
  setLocale("en");
  const za = {
    id: "za",
    name: "Z.AI",
    agent: "claude",
    auth: "claude-custom",
    claudeCustomAuth: "bearer",
    endpoint: "https://models.example.com/anthropic",
    model: "custom-model",
    envKeys: ["ANTHROPIC_API_KEY", "PROJECT_MARKER"],
  };
  const api = {
    listConnections: vi.fn(async () => [za]),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "connected" })),
    signInClaudeNativeAccount: vi.fn(),
    saveConnection: vi.fn(async (profile) => ({ ...profile, envKeys: [] })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await within(await screen.findByRole("article", { name: "Z.AI" })).findByRole("button", { name: /^Edit / }));
  expect(screen.getByLabelText("Authentication method")).toHaveProperty("value", "bearer");
  fireEvent.change(screen.getByLabelText("Connection mode"), { target: { value: "claude-account" } });
  expect(screen.getByLabelText("Connection mode")).toHaveProperty("value", "claude-account");
  expect(screen.queryByLabelText("Model service URL")).toBeNull();
  expect(screen.queryByLabelText("API key (optional)")).toBeNull();
  expect(screen.queryByLabelText("Authentication method")).toBeNull();
  const modelSelector = within(screen.getByRole("combobox", { name: "Model" }));
  expect(modelSelector.getAllByRole("option")).toHaveLength(1);
  expect(modelSelector.getByRole("option", { name: "Default", selected: true })).toBeTruthy();
  expect(screen.queryByText("Advanced")).toBeNull();
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Native Claude" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
    id: "za", name: "Native Claude", agent: "claude", auth: "claude-account", endpoint: "", model: "",
  }));
  const item = within(await screen.findByRole("article", { name: "Native Claude" }));
  expect(item.getByText("Claude Code")).toBeTruthy();
  expect(item.getByText("Claude Code account")).toBeTruthy();
  expect(api.signInClaudeNativeAccount).not.toHaveBeenCalled();
});

it.each([
  { agent: "claude", auth: "claude-custom", invalid: "glm-5.3[2m]", fixed: "glm-5.3[1m]" },
  { agent: "codex", auth: "codex-custom", invalid: "glm-5.3[1m]", fixed: "glm-5.3" },
  { agent: "codex", auth: "codex-custom", invalid: "m".repeat(129), fixed: "m".repeat(128) },
  { agent: "qwen", auth: undefined, invalid: "invalid value", fixed: "team/model:3" },
  { agent: "claude", auth: "claude-custom", invalid: "", fixed: "glm-5.3" },
])("reports the model format at the edited input before saving ($agent/$invalid)", async ({agent, auth, invalid, fixed}) => {
  setLocale("en");
  const profile = { id: "test-model", name: "Test model", agent, auth,
    endpoint: auth ? "https://models.example.com/v1" : "http://127.0.0.1:11434/v1", model: "old-model", envKeys: [] };
  const api = { listConnections: vi.fn(async () => [profile]),
    saveConnection: vi.fn(async (value) => ({ ...profile, ...value })) };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  const field = screen.getByRole("textbox", { name: "Model" });
  fireEvent.change(field, { target: { value: invalid } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  expect(api.saveConnection).not.toHaveBeenCalled();
  expect(field.getAttribute("aria-invalid")).toBe("true");
  expect(document.activeElement).toBe(field);
  const problem = screen.getByRole("alert");
  expect(problem.id).toBe(field.getAttribute("aria-describedby"));
  expect(problem.textContent).toMatch(/model/i);
  if (auth === "claude-custom" && invalid) expect(problem.textContent).toContain("[1m]");
  fireEvent.change(field, { target: { value: fixed } });
  expect(field.getAttribute("aria-invalid")).not.toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledTimes(1));
  expect(api.saveConnection.mock.calls[0][0].model).toBe(fixed);
});

it("persists the Claude Custom server Bearer option without changing which API key is stored", async () => {
  setLocale("en");
  const profile = {
    id: "claude-gateway", name: "Private gateway", agent: "claude",
    auth: "claude-custom", endpoint: "https://models.example.com/dedicated",
    model: "code-model", envKeys: ["ANTHROPIC_API_KEY"],
  };
  const api = {
    listConnections: vi.fn(async () => [profile]),
    saveConnection: vi.fn(async (update) => ({ ...update, envKeys: profile.envKeys })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  const format = screen.getByLabelText("Authentication method");
  expect(format).toHaveProperty("value", "api-key");
  expect(screen.getByRole("option", { name: "Bearer token (Authorization) · ANTHROPIC_AUTH_TOKEN" })).toBeTruthy();
  fireEvent.change(format, { target: { value: "bearer" } });
  expect(screen.getByRole("button", { name: "Remove saved token" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(screen.queryByLabelText("Authentication method")).toBeNull());
  expect(api.saveConnection).toHaveBeenNthCalledWith(1, {
    id: profile.id, name: profile.name, auth: profile.auth, agent: profile.agent,
    endpoint: profile.endpoint, model: profile.model, claudeCustomAuth: "bearer",
  });

  fireEvent.click(screen.getByRole("button", { name: /^Edit / }));
  expect(screen.getByLabelText("Authentication method")).toHaveProperty("value", "bearer");
  expect(screen.getByLabelText("Auth token (optional)")).toHaveProperty("value", "");
  fireEvent.change(screen.getByLabelText("Authentication method"), { target: { value: "api-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(screen.queryByLabelText("Authentication method")).toBeNull());
  expect(api.saveConnection).toHaveBeenNthCalledWith(2, {
    id: profile.id, name: profile.name, auth: profile.auth, agent: profile.agent,
    endpoint: profile.endpoint, model: profile.model,
  });
});

it.each(["selector", "Advanced"])("saves a Claude Custom token via %s as a protected Bearer credential", async (route) => {
  setLocale("en");
  const profile = {
    id: "custom-token", agent: "claude", auth: "claude-custom", name: "Token fixture",
    endpoint: "https://models.example.org/v1", model: "claude", envKeys: ["ANTHROPIC_API_KEY"],
  };
  const api = {
    listConnections: vi.fn(async () => [profile]),
    saveConnection: vi.fn(async (input: AssistantConnectionInput) =>
      ({ ...profile, claudeCustomAuth: input.claudeCustomAuth })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  const edit = async () => fireEvent.click(await screen.findByRole("button", { name: "Edit Token fixture" }));
  await edit();
  const format = screen.getByLabelText("Authentication method");
  expect(screen.getByRole("option", { name: /ANTHROPIC_API_KEY/ })).toHaveProperty("value", "api-key");
  expect(screen.getByRole("option", { name: /ANTHROPIC_AUTH_TOKEN/ })).toHaveProperty("value", "bearer");
  if (route === "Advanced") {
    fireEvent.click(screen.getByText("Advanced"));
    fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
    fireEvent.change(screen.getByLabelText("Variable name"), { target: { value: "ANTHROPIC_AUTH_TOKEN" } });
    expect(screen.getByLabelText("Secret: ANTHROPIC_AUTH_TOKEN")).toMatchObject({ checked: true, disabled: true });
    expect(screen.queryByLabelText("API key (optional)")).toBeNull();
  } else {
    fireEvent.change(format, { target: { value: "bearer" } });
    expect(screen.getByText(/without the Bearer prefix/)).toBeTruthy();
  }
  expect(format).toHaveProperty("value", "bearer");
  const field = screen.getByLabelText(route === "Advanced" ? "Value for ANTHROPIC_AUTH_TOKEN" : "Auth token (optional)");
  expect(field).toHaveProperty("type", "password");
  fireEvent.change(field, { target: { value: "Bearer unwanted-prefix" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  expect(await screen.findByText(/without spaces or the “Bearer” prefix/)).toBeTruthy();
  expect(api.saveConnection).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "new-fixture-token" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledTimes(1));
  expect(api.saveConnection.mock.calls[0][0]).toMatchObject({
    auth: "claude-custom", claudeCustomAuth: "bearer", envPatch: { ANTHROPIC_AUTH_TOKEN: "new-fixture-token" },
  });
  await edit();
  expect(screen.getByLabelText("Auth token (optional)")).toMatchObject({
    value: "", placeholder: "••••••••", type: "password", name: "ANTHROPIC_AUTH_TOKEN",
  });
  fireEvent.click(screen.getByRole("button", { name: "Remove saved token" }));
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledTimes(2));
  expect(api.saveConnection.mock.calls[1][0].envPatch).toEqual({ ANTHROPIC_API_KEY: null });
});

it("never silently overrides a typed Claude credential or carries a token to another server", async () => {
  setLocale("en");
  const api = { listConnections: vi.fn(async () => []), saveConnection: vi.fn() };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change("Agent", "claude");
  change("Connection mode", "claude-custom");
  change("Connection name", "Fixture");
  change("Model", "custom");
  change("Model service URL", "https://first.example.com");
  change("API key (optional)", "typed-key");
  fireEvent.click(screen.getByText("Advanced"));
  fireEvent.click(screen.getByRole("button", { name: "Add variable" }));
  change("Variable name", "ANTHROPIC_AUTH_TOKEN");
  change("Value for ANTHROPIC_AUTH_TOKEN", "new-token");
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  expect(await screen.findByText(/Enter one credential only/)).toBeTruthy();
  expect(api.saveConnection).not.toHaveBeenCalled();
  change("Variable name", "TEAM_REGION");
  expect(screen.getByLabelText("Value for TEAM_REGION")).toHaveProperty("value", "");
  change("Variable name", "ANTHROPIC_AUTH_TOKEN");
  change("Value for ANTHROPIC_AUTH_TOKEN", "new-token");
  change("Model service URL", "https://another.example.com");
  expect(screen.queryByLabelText("Value for ANTHROPIC_AUTH_TOKEN")).toBeNull();
  expect(screen.getByLabelText("API key (optional)")).toHaveProperty("value", "");
});

it("keeps custom and official Claude credentials separate when switching connection modes", async () => {
  setLocale("en");
  const api = { listConnections: vi.fn(async () => []), saveConnection: vi.fn() };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
  const modes = screen.getByLabelText("Connection mode");
  fireEvent.change(screen.getByLabelText("Anthropic API key"), { target: { value: "official-only" } });
  expect(screen.queryByLabelText("Authentication method")).toBeNull();
  fireEvent.change(modes, { target: { value: "claude-custom" } });
  expect(screen.getByLabelText("API key (optional)")).toHaveProperty("value", "");
  fireEvent.change(screen.getByLabelText("Model service URL"), { target: { value: "https://models.example.com/v1" } });
  fireEvent.change(screen.getByLabelText("API key (optional)"), { target: { value: "custom-only" } });
  fireEvent.change(screen.getByLabelText("Authentication method"), { target: { value: "bearer" } });
  expect(screen.getByLabelText("Auth token (optional)")).toHaveProperty("value", "custom-only");
  fireEvent.change(modes, { target: { value: "api" } });
  expect(screen.getByLabelText("Anthropic API key")).toHaveProperty("value", "");
  fireEvent.change(modes, { target: { value: "claude-custom" } });
  expect(screen.getByLabelText("Authentication method")).toHaveProperty("value", "api-key");
  expect(screen.getByLabelText("API key (optional)")).toHaveProperty("value", "");
  expect(screen.getByLabelText("Model service URL")).toHaveProperty("value", "");
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it.each([
  ["codex", "codex-custom", "OPENAI_API_KEY"],
  ["claude", "claude-custom", "ANTHROPIC_API_KEY"],
] as const)("preserves a saved %s custom key on rename but drops it when the URL changes unless replaced", async (agent, auth, keyName) => {
  setLocale("en");
  const base = {
    id: "custom",
    name: "Custom profile",
    agent,
    auth,
    endpoint: "https://models.example.com/v1",
    model: "code-model",
    envKeys: [keyName],
  };
  const api = {
    listConnections: vi.fn(async () => [base]),
    saveConnection: vi.fn(async (update) => ({ ...base, ...update })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  expect(screen.getByLabelText("Connection mode")).toHaveProperty(
    "value",
    auth,
  );
  expect(screen.getByLabelText("API key (optional)")).toHaveProperty(
    "value",
    "",
  );
  expect(screen.getByRole("button", { name: "Remove saved key" })).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Connection name"), {
    target: { value: "Renamed" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await screen.findByText("Renamed");
  expect(api.saveConnection.mock.calls[0][0]).not.toHaveProperty("envPatch");
  fireEvent.click(screen.getByRole("button", { name: /^Edit / }));
  fireEvent.change(screen.getByLabelText("Model service URL"), {
    target: { value: "https://other.example.com/v1" },
  });
  expect(screen.queryByRole("button", { name: "Remove saved key" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenLastCalledWith(
      expect.objectContaining({ envPatch: { [keyName]: null } }),
    ),
  );
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Save connection" }),
    ).toBeNull(),
  );
  fireEvent.click(screen.getByRole("button", { name: /^Edit / }));
  fireEvent.change(screen.getByLabelText("Model service URL"), {
    target: { value: "https://new.example.com/v1" },
  });
  fireEvent.change(screen.getByLabelText("API key (optional)"), {
    target: { value: "new-fixture-key" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenLastCalledWith(
      expect.objectContaining({
        auth,
        endpoint: "https://new.example.com/v1",
        envPatch: { [keyName]: "new-fixture-key" },
      }),
    ),
  );
});

it.each([
  [
    "en",
    [
      "General",
      "Configuration",
      "Terminal",
      "Demonstration",
      "Assistants",
      "Profiles",
    ],
  ],
  [
    "ru",
    [
      "Общие",
      "Конфигурация",
      "Терминал",
      "Демонстрация",
      "Ассистенты",
      "Профили",
    ],
  ],
] as const)(
  "uses the approved global settings tab labels and order in %s",
  (locale, expected) => {
    setLocale(locale);
    vi.stubGlobal("goga", {
      assistant: {},
      terminalPresets: {},
      demoState: vi.fn(),
      listSettings: vi.fn(async () => ({ profiles: [] })),
    });
    const tree = render(<Settings />);
    try {
      expect(
        within(screen.getByRole("navigation"))
          .getAllByRole("button")
          .map((tab) => tab.textContent),
      ).toEqual(expected);
    } finally {
      tree.unmount();
      setLocale("en");
    }
  },
);

it("offers only the model's advertised reasoning, retaining compatible levels when changing model", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    listChatGPTAccounts: vi.fn(async () => [
      { id: "a", label: "Work account", linked: true },
    ]),
    signInChatGPTAccount: vi.fn(),
    listChatGPTModels: vi.fn(async () => [
      { id: "lite", name: "Lite model", reasoningEfforts: ["low", "medium"] },
      {
        id: "full",
        name: "Full model",
        reasoningEfforts: ["medium", "high", "xhigh"],
      },
      { id: "unknown", name: "Unspecified model" },
    ]),
    saveConnection: vi.fn(async (input) => ({
      ...input,
      id: "saved",
      envKeys: [],
    })),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
  await screen.findByRole("option", { name: "Lite model" });
  const model = screen.getByLabelText("Model");
  const reasoning = screen.getByLabelText("Reasoning effort");
  expect(reasoning).toHaveProperty("disabled", true);
  expect(
    screen.getByText("Choose a model to see its reasoning levels."),
  ).toBeTruthy();

  fireEvent.change(model, { target: { value: "lite" } });
  expect(reasoning).toHaveProperty("value", "");
  expect(
    within(reasoning)
      .getAllByRole("option")
      .map((option) => option.textContent),
  ).toEqual(["Default", "Low", "Medium"]);
  fireEvent.change(reasoning, { target: { value: "medium" } });
  fireEvent.change(model, { target: { value: "full" } });
  expect(reasoning).toHaveProperty("value", "medium");
  expect(within(reasoning).queryByRole("option", { name: "Low" })).toBeNull();
  fireEvent.change(reasoning, { target: { value: "high" } });
  fireEvent.change(model, { target: { value: "lite" } });
  expect(reasoning).toHaveProperty("value", "");

  fireEvent.change(model, { target: { value: "unknown" } });
  expect(reasoning).toHaveProperty("disabled", true);
  expect(within(reasoning).getAllByRole("option")).toHaveLength(1);
  expect(
    screen.getByText("This model does not list selectable reasoning levels."),
  ).toBeTruthy();
  fireEvent.change(model, { target: { value: "full" } });
  fireEvent.change(reasoning, { target: { value: "high" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() =>
    expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: "full", reasoningEffort: "high" }),
    ),
  );
  expect(api.send).not.toHaveBeenCalled();
});

it.each([{ efforts: undefined }, { efforts: ["high"] }])(
  "requires explicit reset of an unsupported saved level (new levels: $efforts)",
  async ({ efforts }) => {
    setLocale("en");
    const saved = {
      id: "saved",
      name: "Codex",
      agent: "codex",
      auth: "chatgpt",
      endpoint: "",
      model: "model",
      chatGPTAccountId: "a",
      reasoningEffort: "max",
      envKeys: [],
    };
    const api = {
      listConnections: vi.fn(async () => [saved]),
      listChatGPTAccounts: vi.fn(async () => [
        { id: "a", label: "Work account", linked: true },
      ]),
      signInChatGPTAccount: vi.fn(),
      listChatGPTModels: vi.fn(async () => [
        { id: "model", name: "Current model", reasoningEfforts: efforts },
      ]),
      saveConnection: vi.fn(async (input) => ({ ...input, envKeys: [] })),
    };
    vi.stubGlobal("goga", { assistant: api });
    render(<AssistantSettings />);
    fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
    await screen.findByRole("option", { name: "Current model" });
    const reasoning = screen.getByLabelText("Reasoning effort");
    expect(reasoning).toHaveProperty("value", "max");
    expect(reasoning).toHaveProperty("disabled", false);
    expect(screen.getByText(/Maximum is no longer available/)).toBeTruthy();
    const save = screen.getByRole("button", { name: "Save connection" });
    expect(save).toHaveProperty("disabled", true);
    fireEvent.change(reasoning, { target: { value: "" } });
    expect(save).toHaveProperty("disabled", false);
    fireEvent.click(save);
    await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
    expect(api.saveConnection.mock.calls[0][0]).not.toHaveProperty(
      "reasoningEffort",
    );
  },
);

it("reopens a supported saved level and resets it when switching accounts even with the same model", async () => {
  setLocale("en");
  const saved = {
    id: "saved",
    name: "Codex",
    agent: "codex",
    auth: "chatgpt",
    endpoint: "",
    model: "model",
    chatGPTAccountId: "a",
    reasoningEffort: "high",
    envKeys: [],
  };
  const api = {
    listConnections: vi.fn(async () => [saved]),
    listChatGPTAccounts: vi.fn(async () => [
      { id: "a", label: "Work account", linked: true },
      { id: "b", label: "Personal account", linked: true },
    ]),
    signInChatGPTAccount: vi.fn(),
    listChatGPTModels: vi.fn(async () => [
      { id: "model", name: "Shared model", reasoningEfforts: ["high"] },
    ]),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  await screen.findByRole("option", { name: "High" });
  const reasoning = screen.getByLabelText("Reasoning effort");
  expect(reasoning).toHaveProperty("value", "high");
  fireEvent.change(screen.getByLabelText("ChatGPT account"), {
    target: { value: "b" },
  });
  await screen.findByRole("option", { name: "Shared model" });
  fireEvent.change(screen.getByLabelText("Model"), {
    target: { value: "model" },
  });
  expect(reasoning).toHaveProperty("value", "");
  fireEvent.change(screen.getByLabelText("Connection mode"), {
    target: { value: "api" },
  });
  expect(screen.queryByLabelText("Reasoning effort")).toBeNull();
});

const legacyClaudeFixture = "00000000-0000-4000-8000-000000000001";
const personalClaudeFixture = "00000000-0000-4000-8000-000000000011";
const teamClaudeFixture = "00000000-0000-4000-8000-000000000012";
const teamClaudeEmail = "qa+team@example.invalid";

it.each(["chatgpt", "claude-account"] as const)(
  "saves %s edits with the original model and effort without waiting for the model list",
  async (auth) => {
    setLocale("en");
    const codex = auth === "chatgpt";
    const selection = codex
      ? { chatGPTAccountId: teamClaudeFixture, reasoningEffort: "high" }
      : { claudeNativeAccountId: teamClaudeFixture, claudeEffort: "high" };
    const saved = {
      id: "saved", name: "Existing", agent: codex ? "codex" : "claude", auth,
      endpoint: "", model: "saved-model", envKeys: [], ...selection,
    };
    const models = vi.fn()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce([]);
    const api = {
      listConnections: vi.fn(async () => [saved]),
      listChatGPTAccounts: vi.fn(async () => [{ id: teamClaudeFixture, linked: true }]),
      signInChatGPTAccount: vi.fn(),
      listChatGPTModels: models,
      listClaudeNativeAccounts: vi.fn(async () => [{ id: teamClaudeFixture, state: "connected" }]),
      listClaudeNativeModels: models,
      saveConnection: vi.fn(async (value: AssistantConnectionInput) => ({ ...saved, ...value })),
    };
    vi.stubGlobal("goga", { assistant: api });
    render(<AssistantSettings />);
    for (const [index, state] of ["pending", "offline", "empty"].entries()) {
      fireEvent.click(await screen.findByRole("button", { name: "Edit Existing" }));
      await waitFor(() => expect(models).toHaveBeenCalledTimes(index + 1));
      if (state !== "pending") {
        await screen.findByText("You can still save changes with the current model.");
        expect(screen.getByRole("button", { name: "Retry loading models" })).toBeTruthy();
      }
      const model = screen.getByRole("combobox", { name: "Model" });
      expect(model).toHaveProperty("value", saved.model);
      expect(within(model).getByRole("option", { name: saved.model, selected: true })).toBeTruthy();
      expect(screen.queryByText("Choose a model to see its reasoning levels.")).toBeNull();
      const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
      expect(effort).toHaveProperty("value", "high");
      expect(effort).toHaveProperty("disabled", true);
      fireEvent.change(screen.getByRole("textbox", { name: "Additional instructions" }), {
        target: { value: state },
      });
      const save = screen.getByRole("button", { name: "Save connection" });
      expect(save).toHaveProperty("disabled", false);
      fireEvent.click(save);
      await waitFor(() => expect(api.saveConnection).toHaveBeenCalledTimes(index + 1));
      expect(api.saveConnection).toHaveBeenLastCalledWith(expect.objectContaining({
        id: saved.id, auth, model: saved.model, ...selection, systemPrompt: state,
      }));
    }
    await screen.findByRole("button", { name: "Edit Existing" });
    expect(models).toHaveBeenCalledTimes(3);
  },
);

it.each(["chatgpt", "claude-account"] as const)(
  "connects another %s account in the editor, retaining its name and using the new account only on Save",
  async (auth) => {
    setLocale("en");
    const claude = auth === "claude-account";
    const oldId = personalClaudeFixture, newId = teamClaudeFixture;
    let newClaudeLinked = false;
    const catalog = async (id: string) => [{ id: "model-" + id, name: id === oldId ? "Original model" : "New model" }];
    const api = {
      listConnections: vi.fn(async () => []),
      listChatGPTAccounts: vi.fn(async () => [{ id: oldId, label: "Original", linked: true }]),
      signInChatGPTAccount: vi.fn(async () => ({ id: newId, label: "Connected", linked: true })),
      listChatGPTModels: vi.fn(catalog),
      claudeNativeAccountStatus: vi.fn(async () => ({ state: "connected" })),
      listClaudeNativeAccounts: vi.fn(async () => [
        { id: oldId, state: "connected" },
        ...(newClaudeLinked ? [{ id: newId, email: teamClaudeEmail, state: "connected" }] : []),
      ]),
      signInClaudeNativeAccount: vi.fn(async () => {
        newClaudeLinked = true;
        return { state: "connected" };
      }),
      listClaudeNativeModels: vi.fn(catalog),
      saveConnection: vi.fn(async (input) => ({ ...input, id: "saved", envKeys: [] })),
      send: vi.fn(), checkConnection: vi.fn(),
    };
    vi.stubGlobal("goga", { assistant: api });
    render(<AssistantSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
    if (claude) {
      fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
      fireEvent.change(screen.getByLabelText("Connection mode"), { target: { value: auth } });
    }
    const accountLabel = claude ? "Claude Code account" : "ChatGPT account";
    const catalogSelect = screen.getByLabelText("Model");
    await within(catalogSelect).findByRole("option", { name: "Original model" });
    fireEvent.change(catalogSelect, { target: { value: "model-" + oldId } });
    const name = screen.getByLabelText("Connection name");
    fireEvent.change(name, { target: { value: "My unfinished connection" } });
    fireEvent.click(screen.getByRole("button", { name: "Connect another account" }));
    await within(catalogSelect).findByRole("option", { name: "New model" });
    expect(screen.getByLabelText(accountLabel)).toHaveProperty("value", newId);
    expect(name).toHaveProperty("value", "My unfinished connection");
    expect(catalogSelect).toHaveProperty("value", "");
    expect(api.saveConnection).not.toHaveBeenCalled();
    expect(api.checkConnection).not.toHaveBeenCalled();
    expect(api.send).not.toHaveBeenCalled();
    expect(api.signInChatGPTAccount).toHaveBeenCalledTimes(claude ? 0 : 1);
    expect(api.signInClaudeNativeAccount).toHaveBeenCalledTimes(claude ? 1 : 0);
    fireEvent.change(catalogSelect, { target: { value: "model-" + newId } });
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
    await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
      agent: claude ? "claude" : "codex", auth, name: "My unfinished connection",
      endpoint: "", model: "model-" + newId, [claude ? "claudeNativeAccountId" : "chatGPTAccountId"]: newId,
    }));
    expect(await screen.findByRole("button", { name: "Edit My unfinished connection" })).toBeTruthy();
    expect(screen.queryByLabelText("Connection name")).toBeNull();
  },
);

it("starts Claude browser sign-in in one click and shows the provider email without saving a connection", async () => {
  setLocale("en");
  let linked = false;
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => [
      { id: legacyClaudeFixture, state: "signed-out" },
      ...(linked ? [{id: teamClaudeFixture, label: "Old account label", email: teamClaudeEmail, state: "connected"}] : []),
    ]),
    signInClaudeNativeAccount: vi.fn(async () => {
      linked = true;
      return { state: "connected" };
    }),
    saveConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const add = await providerChoice("Connect Claude");
  await waitFor(() => expect(add.disabled).toBe(false));
  fireEvent.click(add);
  expect(api.signInClaudeNativeAccount).toHaveBeenCalledExactlyOnceWith({ add: true });
  const card = within(await screen.findByRole("region", { name: "Claude Code accounts" }));
  expect(card.queryByRole("textbox")).toBeNull();
  const row = (await card.findByText(teamClaudeEmail)).closest("li")!;
  expect(card.queryByText("Old account label")).toBeNull();
  expect(within(row).getByText("Connected")).toBeTruthy();
  expect(api.saveConnection).not.toHaveBeenCalled();
});

it("signs out and reconnects only the selected Claude Code account row", async () => {
  setLocale("en");
  let connected = true;
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "connected" })),
    listClaudeNativeAccounts: vi.fn(async () => [
      { id: legacyClaudeFixture, state: "connected" },
      { id: teamClaudeFixture, email: teamClaudeEmail, state: connected ? "connected" : "signed-out" },
    ]),
    signInClaudeNativeAccount: vi.fn(async () => { connected = true; return { state: "connected" }; }),
    signOutClaudeNativeAccount: vi.fn(async () => { connected = false; return { state: "signed-out" }; }),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const card = within(screen.getByRole("region", { name: "Claude Code accounts" }));
  const personal = within((await card.findByText("Claude Code account 1")).closest("li")!);
  const team = within((await card.findByText(teamClaudeEmail)).closest("li")!);
  fireEvent.click(team.getByRole("button", { name: "Sign out…" }));
  expect(personal.queryByRole("button", { name: "Sign out" })).toBeNull();
  expect(within(screen.getByRole("dialog")).getByText(/Sign out of «qa\+team@example\.invalid»/)).toBeTruthy();
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
  expect(api.signOutClaudeNativeAccount).toHaveBeenCalledExactlyOnceWith(teamClaudeFixture);
  await team.findByText("Signed out");
  expect(team.getByText("Claude Code account 2")).toBeTruthy();
  expect(team.queryByText(teamClaudeEmail)).toBeNull();
  expect(personal.getByText("Connected")).toBeTruthy();
  fireEvent.click(team.getByRole("button", { name: "Sign in again" }));
  expect(api.signInClaudeNativeAccount).toHaveBeenCalledExactlyOnceWith({ accountId: teamClaudeFixture });
  await team.findByText("Connected");
});

it.each([true, false])(
  "binds only the chosen Claude account in the new connection (multiple linked: %s)",
  async (multiple) => {
    setLocale("en");
    const api = {
      listConnections: vi.fn(async () => []),
      claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
      listClaudeNativeAccounts: vi.fn(async () => [
        { id: personalClaudeFixture, email: "qa+personal@example.invalid", state: "connected" },
        { id: teamClaudeFixture, email: teamClaudeEmail, state: multiple ? "connected" : "signed-out" },
      ]),
      signInClaudeNativeAccount: vi.fn(),
      saveConnection: vi.fn(async () => undefined),
    };
    vi.stubGlobal("goga", { assistant: api });
    render(<AssistantSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Add connection" }));
    fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
    fireEvent.change(screen.getByLabelText("Connection mode"), { target: { value: "claude-account" } });
    const name = screen.getByLabelText<HTMLInputElement>("Connection name");
    expect(name.value).toBe("");
    fireEvent.change(name, { target: { value: "Claude fixture" } });
    const picker = screen.getByRole("combobox", { name: "Claude Code account" }) as HTMLSelectElement;
    const save = screen.getByRole("button", { name: "Save connection" }) as HTMLButtonElement;
    if (multiple) {
      expect(picker.value).toBe("");
      expect(save.disabled).toBe(true);
      fireEvent.change(picker, { target: { value: teamClaudeFixture } });
      expect(within(picker).getByRole("option", { name: teamClaudeEmail, selected: true })).toBeTruthy();
    } else {
      await waitFor(() => expect(picker.value).toBe(personalClaudeFixture));
      const signedOut = within(picker).getByRole("option", { name: "Claude Code account 2 · Signed out" }) as HTMLOptionElement;
      expect(signedOut.disabled).toBe(true);
    }
    fireEvent.click(save);
    await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
      name: "Claude fixture", agent: "claude", auth: "claude-account", endpoint: "", model: "",
      claudeNativeAccountId: multiple ? teamClaudeFixture : personalClaudeFixture,
    }));
  },
);

it("preserves an accountless native Claude connection on the legacy profile even when another account is connected", async () => {
  setLocale("en");
  const connection = {
    id: "legacy-assistant", name: "Existing Claude", agent: "claude", auth: "claude-account",
    endpoint: "", model: "", envKeys: [],
  };
  const api = {
    listConnections: vi.fn(async () => [connection]),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => [
      { id: legacyClaudeFixture, state: "signed-out" },
      { id: teamClaudeFixture, email: teamClaudeEmail, state: "connected" },
    ]),
    signInClaudeNativeAccount: vi.fn(),
    saveConnection: vi.fn(async () => undefined),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  const card = await screen.findByRole("article", { name: "Existing Claude" });
  fireEvent.click(within(card).getByRole("button", { name: /^Edit / }));
  const picker = screen.getByRole("combobox", { name: "Claude Code account" }) as HTMLSelectElement;
  expect(picker.value).toBe(legacyClaudeFixture);
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Renamed Claude" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
    id: "legacy-assistant", name: "Renamed Claude", agent: "claude", auth: "claude-account",
    endpoint: "", model: "", claudeNativeAccountId: legacyClaudeFixture,
  }));
});

it("can cancel a new Claude browser sign-in before its account ID is known", async () => {
  setLocale("en");
  let finish!: (value: {state: "connected"}) => void;
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => []),
    signInClaudeNativeAccount: vi.fn(() => new Promise((resolve: typeof finish) => { finish = resolve; })),
    cancelClaudeNativeAccountSignIn: vi.fn(async () => ({ state: "signed-out" })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const add = await providerChoice("Connect Claude");
  await waitFor(() => expect(add.disabled).toBe(false));
  fireEvent.click(add);
  expect(api.signInClaudeNativeAccount).toHaveBeenCalledExactlyOnceWith({ add: true });
  fireEvent.click(await screen.findByRole("button", { name: "Cancel Claude Code sign-in" }));
  expect(api.cancelClaudeNativeAccountSignIn).toHaveBeenCalledExactlyOnceWith();
  await screen.findByText("No accounts yet");
  finish({state: "connected"});
  await waitFor(() => expect(api.listClaudeNativeAccounts).toHaveBeenCalledTimes(2));
  expect(screen.queryByText("Connected")).toBeNull();
});

it("retries a failed Claude account lookup without trying to sign in automatically", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "connected" })),
    listClaudeNativeAccounts: vi.fn()
      .mockRejectedValueOnce(new Error("fixture-only private status output"))
      .mockResolvedValueOnce([{ id: teamClaudeFixture, email: teamClaudeEmail, state: "connected" }]),
    signInClaudeNativeAccount: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const card = within(screen.getByRole("region", { name: "Claude Code accounts" }));
  expect((await card.findByRole("alert")).textContent).toBe("Could not load Claude Code accounts.");
  expect(card.queryByText("fixture-only private status output")).toBeNull();
  fireEvent.click(card.getByRole("button", { name: "Reload accounts" }));
  expect(await card.findByText(teamClaudeEmail)).toBeTruthy();
  expect(card.queryByRole("alert")).toBeNull();
  expect(api.signInClaudeNativeAccount).not.toHaveBeenCalled();
});

it("no longer shows a Claude account email after sign-out when refreshing the list fails", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn()
      .mockResolvedValueOnce([{ id: teamClaudeFixture, email: teamClaudeEmail, state: "connected" }])
      .mockRejectedValueOnce(new Error("fixture-only network error")),
    signOutClaudeNativeAccount: vi.fn(async () => ({ state: "signed-out" })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  openSettingsSection("Accounts");
  const card = within(screen.getByRole("region", { name: "Claude Code accounts" }));
  const row = within((await card.findByText(teamClaudeEmail)).closest("li")!);
  fireEvent.click(row.getByRole("button", { name: "Sign out…" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
  await card.findByText("Could not load Claude Code accounts.");
  expect(row.getByText("Signed out")).toBeTruthy();
  expect(row.getByText("Claude Code account 1")).toBeTruthy();
  expect(card.queryByText(teamClaudeEmail)).toBeNull();
});

it("loads the sole connected Claude account’s catalogue and saves the selected runtime model ID", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => [
      { id: teamClaudeFixture, email: teamClaudeEmail, state: "connected" },
    ]),
    listClaudeNativeModels: vi.fn(async () => [{ id: "fixture-sonnet", name: "Fixture Sonnet" }]),
    saveConnection: vi.fn(async (profile) => ({ ...profile, id: "fixture-id", envKeys: [] })),
    signInClaudeNativeAccount: vi.fn(),
    send: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
  fireEvent.change(screen.getByLabelText("Connection mode"), { target: { value: "claude-account" } });
  const picker = screen.getByRole("combobox", { name: "Model" });
  expect(picker).toHaveProperty("value", "");
  expect(within(picker).getByRole("option", { name: "Default", selected: true })).toBeTruthy();
  await within(picker).findByRole("option", { name: "Fixture Sonnet" });
  fireEvent.change(picker, { target: { value: "fixture-sonnet" } });
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Subscription fixture" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
    name: "Subscription fixture", agent: "claude", auth: "claude-account",
    endpoint: "", model: "fixture-sonnet", claudeNativeAccountId: teamClaudeFixture,
  }));
  expect(api.listClaudeNativeModels.mock.calls).toEqual([[teamClaudeFixture], [teamClaudeFixture, "fixture-sonnet"]]);
  expect(api.signInClaudeNativeAccount).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it("does not borrow a stale Claude model catalogue or carry an explicit model across accounts", async () => {
  setLocale("en");
  let finishPrevious!: (models: {id: string; name: string}[]) => void;
  const saved = {
    id: "saved-claude", name: "Saved Claude fixture", agent: "claude", auth: "claude-account",
    endpoint: "", model: "fixture-opus", envKeys: [], claudeNativeAccountId: personalClaudeFixture,
  };
  const api = {
    listConnections: vi.fn(async () => [saved]),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => [
      { id: personalClaudeFixture, state: "connected" },
      { id: teamClaudeFixture, email: teamClaudeEmail, state: "connected" },
    ]),
    listClaudeNativeModels: vi.fn((accountId: string) => accountId === personalClaudeFixture
      ? new Promise<{id: string; name: string}[]>((resolve) => { finishPrevious = resolve; })
      : Promise.resolve([{ id: "fixture-haiku", name: "Fixture Haiku" }])),
    saveConnection: vi.fn(async (profile) => ({ ...profile, envKeys: [] })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  await screen.findByText("Loading Claude Code models…");
  const picker = screen.getByRole("combobox", { name: "Model" });
  expect(picker).toHaveProperty("value", "fixture-opus");
  const account = screen.getByRole("combobox", { name: "Claude Code account" });
  fireEvent.change(account, { target: { value: teamClaudeFixture } });
  expect(picker).toHaveProperty("value", "");
  await within(picker).findByRole("option", { name: "Fixture Haiku" });
  await act(async () => finishPrevious([{id: "fixture-opus", name: "Fixture Opus"}]));
  expect(within(picker).queryByRole("option", { name: "Fixture Opus" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
    id: saved.id, name: saved.name, agent: "claude", auth: "claude-account",
    endpoint: "", model: "", claudeNativeAccountId: teamClaudeFixture,
  }));
});

it("keeps a saved unavailable Claude model selected until the user explicitly chooses Default", async () => {
  setLocale("en");
  const saved = {
    id: "retired-claude", name: "Retired model fixture", agent: "claude", auth: "claude-account",
    endpoint: "", model: "fixture-retired", envKeys: [], claudeNativeAccountId: teamClaudeFixture,
  };
  const api = {
    listConnections: vi.fn(async () => [saved]),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => [
      { id: teamClaudeFixture, email: teamClaudeEmail, state: "connected" },
    ]),
    listClaudeNativeModels: vi.fn()
      .mockRejectedValueOnce(new Error("fixture confidential provider output"))
      .mockResolvedValueOnce([{ id: "fixture-current", name: "Fixture Current" }]),
    saveConnection: vi.fn(async (profile) => ({ ...profile, envKeys: [] })),
    signInClaudeNativeAccount: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: /^Edit / }));
  const retry = await screen.findByRole("button", { name: "Retry loading models" });
  expect(screen.getByText("Could not load Claude Code models.")).toBeTruthy();
  expect(screen.queryByText("fixture confidential provider output")).toBeNull();
  fireEvent.click(retry);
  const picker = screen.getByRole("combobox", { name: "Model" });
  await within(picker).findByRole("option", { name: "Fixture Current" });
  expect(within(picker).getByRole("option", { name: "Unavailable: fixture-retired", selected: true }))
    .toHaveProperty("disabled", true);
  const save = screen.getByRole("button", { name: "Save connection" });
  expect(save).toHaveProperty("disabled", true);
  expect(api.saveConnection).not.toHaveBeenCalled();
  expect(api.signInClaudeNativeAccount).not.toHaveBeenCalled();
  fireEvent.change(picker, { target: { value: "" } });
  fireEvent.click(save);
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
    id: saved.id, name: saved.name, agent: "claude", auth: "claude-account",
    endpoint: "", model: "", claudeNativeAccountId: teamClaudeFixture,
  }));
});

it("can save Default when Claude Code model discovery fails", async () => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => []),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => [
      { id: teamClaudeFixture, state: "connected" },
    ]),
    listClaudeNativeModels: vi.fn().mockRejectedValue(new Error("fixture model catalogue failed")),
    saveConnection: vi.fn(async (profile) => ({ ...profile, id: "fixture-id", envKeys: [] })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Add connection" }));
  fireEvent.change(screen.getByLabelText("Agent"), { target: { value: "claude" } });
  fireEvent.change(screen.getByLabelText("Connection mode"), { target: { value: "claude-account" } });
  await screen.findByText("Could not load Claude Code models.");
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveProperty("value", "");
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Default model fixture" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledExactlyOnceWith({
    agent: "claude", auth: "claude-account", name: "Default model fixture", endpoint: "",
    model: "", claudeNativeAccountId: teamClaudeFixture,
  }));
});

it("uses one folder control, shows its path, and keeps an edited name on a cancelled or changed pick", async () => {
  setLocale("en");
  const first = { id: "pick-1", path: "/demo/skills", name: "skills", skills: [{ name: "review" }] };
  const second = { ...first, id: "pick-2", path: "/demo/updated", name: "updated" };
  const api = {
    listConnections: async () => [], assistantSkillFolders: async () => [],
    assistantPickSkillFolder: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(null).mockResolvedValueOnce(second),
    assistantAddSkillFolder: vi.fn().mockResolvedValue(undefined),
  };
  vi.stubGlobal("goga", { assistant: api }); render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Skills" }));
  await screen.findByText("No skill folders connected.");
  fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
  const modal = within(screen.getByRole("dialog"));
  expect(modal.queryByRole("textbox")).toBeNull();
  fireEvent.click(modal.getByRole("button", { name: "Choose folder…" }));
  const change = await modal.findByRole<HTMLButtonElement>("button", { name: "Change folder…" });
  const name = modal.getByRole<HTMLInputElement>("textbox", { name: "Name in Goga" });
  expect(name.value).toBe("skills");
  expect(change.getAttribute("aria-describedby")?.split(" ").some(id => document.getElementById(id)?.textContent === first.path)).toBe(true);
  fireEvent.change(name, { target: { value: "My collection" } });
  fireEvent.click(change); await waitFor(() => expect(change.disabled).toBe(false));
  expect(name.value).toBe("My collection");
  expect(modal.getByText(first.path)).toBeTruthy();
  fireEvent.click(change); await modal.findByText(second.path);
  expect(name.value).toBe("My collection");
  fireEvent.click(modal.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(api.assistantAddSkillFolder).toHaveBeenCalledExactlyOnceWith("pick-2", "My collection"));
});

it("registers a named skill folder picked by the host and detaches only on confirmation", async () => {
  setLocale("en");
  const selected = { id: "pending", path: "/fixture/skills", name: "skills", skills: [{ name: "review" }] };
  let folders: typeof selected[] = [];
  const api = {
    listConnections: async () => [], assistantSkillFolders: vi.fn(async () => folders),
    assistantPickSkillFolder: vi.fn(async () => selected),
    assistantAddSkillFolder: vi.fn(async (_ticket: string, name: string) => { folders = [{ ...selected, id: "folder", name }]; }),
    assistantRemoveSkillFolder: vi.fn(async () => { folders = []; }),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(screen.getByRole("button", { name: "Skills" }));
  expect(await screen.findByText("No skill folders connected.")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
  const modal = within(screen.getByRole("dialog"));
  fireEvent.click(modal.getByRole("button", { name: "Choose folder…" }));
  await modal.findByText("/fixture/skills");
  fireEvent.change(modal.getByRole("textbox", { name: "Name in Goga" }), { target: { value: "Team" } });
  fireEvent.click(modal.getByRole("button", { name: "Add" }));
  expect(await screen.findByRole("button", { name: "Disconnect Team" })).toBeTruthy();
  expect(api.assistantAddSkillFolder).toHaveBeenCalledExactlyOnceWith("pending", "Team");
  fireEvent.click(screen.getByRole("button", { name: "Disconnect Team" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  expect(api.assistantRemoveSkillFolder).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Disconnect Team" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Disconnect" }));
  expect(await screen.findByText("No skill folders connected.")).toBeTruthy();
  expect(api.assistantRemoveSkillFolder).toHaveBeenCalledExactlyOnceWith("folder");
});

it("inherits new skills, preserves missing exclusions, and saves opt-outs only for the edited connection", async () => {
  setLocale("en");
  const row = { id: "local", name: "Local", agent: "qwen", endpoint: "http://127.0.0.1:1234/v1", model: "fixture", envKeys: [],
    skillExclusions: { folder: ["missing"] } };
  const api = {
    listConnections: async () => [row], saveConnection: vi.fn(async (r: AssistantConnectionInput) => ({ ...row, ...r })),
    assistantSkillFolders: vi.fn(async () => [{ id: "folder", name: "Team", path: "/fixture/skills", skills: [{ name: "one" },{ name:"two" }] }]),
  };
  vi.stubGlobal("goga", { assistant: api });
  const reload = vi.fn(); window.addEventListener("goga-assistant-connections", reload);
  try {
    render(<AssistantSettings />);
    fireEvent.click(await screen.findByRole("button", { name:"Edit Local" }));
    const group = await screen.findByRole<HTMLInputElement>("checkbox", { name: "Team" });
    expect(group.checked).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: /Team.*fixture/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "two" }));
    expect(group.indeterminate).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Skills" }));
    expect(screen.getByRole("dialog", { name: "Discard changes?" })).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect((screen.getByRole("checkbox", { name: "two" }) as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole("button", { name:"Save connection" }));
    await waitFor(()=>expect(api.saveConnection).toHaveBeenCalledWith(expect.objectContaining({
      id: "local", skillExclusions: { folder: ["missing","two"] },
    })));
    expect(reload).not.toHaveBeenCalled();
  } finally { window.removeEventListener("goga-assistant-connections",reload); }
});

it.each([
  ["codex","chatgpt"], ["codex","codex-custom"], ["claude","claude-account"],
  ["claude","claude-custom"], ["qwen",undefined], ["opencode",undefined],
] as const)("can opt a whole folder out and back into new chats with %s / %s", async(agent,auth)=>{
  setLocale("en");
  const row={
    id:"edited",name:"Fixture",agent,auth,envKeys:[],
    endpoint:auth==="claude-account"||auth==="chatgpt"?"":"https://model.example/v1",
    model:auth==="claude-account"?"":"fixture",...(auth==="chatgpt"?{chatGPTAccountId:"account"}:{}),
  };
  const api={
    listConnections: vi.fn(async()=>[row]),
    assistantSkillFolders: vi.fn(async()=>[{id:"folder",name:"Library",path:"/fixture/skills",skills:[{name:"review"}]}]),
    saveConnection: vi.fn(async(r:AssistantConnectionInput)=>({...row,...r})),
    listChatGPTAccounts: vi.fn(async()=>[{id:"account",label:"Work",linked:true}]),
    listChatGPTModels: vi.fn(async()=>[{id:"fixture",name:"Fixture",default:true}]),
    signInChatGPTAccount:vi.fn(),signInClaudeNativeAccount:vi.fn(),
    claudeNativeAccountStatus:vi.fn(async()=>({state:"connected"})),
  };
  vi.stubGlobal("goga",{assistant:api});
  render(<AssistantSettings/>);
  for(const excludes of [true,false]){
    fireEvent.click(await screen.findByRole("button",{name:"Edit Fixture"}));
    const box=await screen.findByRole<HTMLInputElement>("checkbox",{name:"Library"});
    expect(box.checked).toBe(excludes);
    fireEvent.click(box);
    const save=screen.getByRole<HTMLButtonElement>("button",{name:"Save connection"});
    await waitFor(()=>expect(save.disabled).toBe(false));fireEvent.click(save);
    await waitFor(()=>expect(api.saveConnection).toHaveBeenLastCalledWith(expect.objectContaining({
      id:"edited",skillExclusions:excludes?{folder:false}:{},
    })));
  }
});

it("never installs on picker cancellation, empty folder, duplicate path or duplicate display name", async()=>{
  setLocale("en");
  const old={id:"old",name:"Team",path:"/fixture/team",skills:[{name:"review"}]};
  const next={id:"ticket",name:"Team",path:"/fixture/other",skills:[{name:"draft"}]};
  const api={listConnections:async()=>[],assistantSkillFolders:async()=>[old],
    assistantPickSkillFolder:vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({...next,path:old.path})
      .mockResolvedValueOnce({...next,skills:[]}).mockResolvedValueOnce(next),
    assistantAddSkillFolder:vi.fn(),assistantRemoveSkillFolder:vi.fn()};
  vi.stubGlobal("goga",{assistant:api});render(<AssistantSettings/>);
  fireEvent.click(screen.getByRole("button",{name:"Skills"}));
  await screen.findByRole("button",{name:"Disconnect Team"});
  fireEvent.click(screen.getByRole("button",{name:"Add folder"}));
  const modal=within(screen.getByRole("dialog"));
  const pick=modal.getByRole<HTMLButtonElement>("button",{name:"Choose folder…"});
  const add=modal.getByRole<HTMLButtonElement>("button",{name:"Add"});
  fireEvent.click(pick);await waitFor(()=>expect(pick.disabled).toBe(false));expect(add.disabled).toBe(true);
  for(const text of ["This folder is already connected.","No skills found.","This name is already in use."]){
    fireEvent.click(pick);
    await waitFor(()=>expect(modal.getByRole("alert").textContent).toContain(text));
    expect(add.disabled).toBe(true);
  }
  fireEvent.click(modal.getByRole("button",{name:"Cancel"}));
  expect(api.assistantAddSkillFolder).not.toHaveBeenCalled();
});

it.each(["claude-account", "claude-custom"] as const)(
  "shows the correct Claude effort control for %s and isolates the setting on mode switches",
  async auth => {
    setLocale("en");
    const supported = "claude-opus-4-6", other = "glm-5.3[1m]";
    const initial: AssistantConnectionInput = {
      id: "model-effort", agent: "claude", auth, name: "Effort fixture",
      model: supported, endpoint: auth === "claude-account" ? "" : "https://models.example.org",
      ...(auth === "claude-account" && { claudeNativeAccountId: teamClaudeFixture }),
    };
    let current = initial;
    const api = {
      listConnections: vi.fn(async () => [{ ...current, envKeys: [] }]),
      claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
      listClaudeNativeAccounts: vi.fn(async () => [{ id: teamClaudeFixture, state: "connected" }]),
      listClaudeNativeModels: vi.fn(async (_account: string, selected?: string) => [
        { id: supported, name: "Supported fixture", ...(selected === supported && { efforts: ["low", "high"] }) },
        { id: other, name: "Unrecognized fixture" },
      ]),
      getClaudeCustomEffortCapabilities: vi.fn(async ({ model }: { model: string }) => ({
        status: "known", levels: model === supported ? ["low", "high"] : [],
      })),
      saveConnection: vi.fn(async (input: AssistantConnectionInput) => {
        current = input;
        return { ...input, envKeys: [] };
      }),
    };
    vi.stubGlobal("goga", { assistant: api });
    render(<AssistantSettings />);
    const open = async () => fireEvent.click(await screen.findByRole("button", { name: "Edit Effort fixture" }));
    const save = () => fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
    await open();
    const effortRole = auth === "claude-account" ? "combobox" : "textbox";
    const effort = await screen.findByRole(effortRole, { name: "Reasoning effort" });
    if (auth === "claude-account") {
      expect(within(effort).getByRole("option", { name: "Claude Code default", selected: true })).toBeTruthy();
      expect(within(effort).queryByRole("option", { name: "Off" })).toBeNull();
    } else {
      expect(effort.getAttribute("placeholder")).toBe("Claude Code default");
    }
    fireEvent.change(effort, { target: { value: "high" } });
    save();
    await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
    expect(current).toMatchObject({ model: supported, claudeEffort: "high" });
    expect(current).not.toHaveProperty("reasoningEffort");
    await open();
    expect(await screen.findByRole(effortRole, { name: "Reasoning effort" })).toHaveProperty("value", "high");
    const model = screen.getByLabelText("Model");
    fireEvent.change(model, { target: { value: other } });
    if (auth === "claude-custom") {
      expect(screen.queryByRole("button", { name: "Check supported levels" })).toBeNull();
      const custom = screen.getByRole("textbox", { name: "Reasoning effort" });
      expect(custom).toHaveProperty("value", "high");
      fireEvent.change(custom, { target: { value: "" } });
    } else {
      expect(screen.queryByRole("combobox", { name: "Reasoning effort" })).toBeNull();
    }
    fireEvent.change(model, { target: { value: supported } });
    expect(await screen.findByRole(effortRole, { name: "Reasoning effort" })).toHaveProperty("value", "");
    save();
    await waitFor(() => expect(api.saveConnection).toHaveBeenCalledTimes(2));
    expect(current).not.toHaveProperty("claudeEffort");
    await open();
    fireEvent.change(await screen.findByRole(effortRole, { name: "Reasoning effort" }), { target: { value: auth === "claude-custom" ? "provider.v2" : "high" } });
    const nextMode = auth === "claude-account" ? "claude-custom" : "claude-account";
    fireEvent.change(screen.getByLabelText("Connection mode"), { target: { value: nextMode } });
    expect(screen.queryByRole("combobox", { name: "Reasoning effort" })).toBeNull();
    const nextModel = screen.getByLabelText("Model");
    if (nextMode === "claude-account") await within(nextModel).findByRole("option", { name: "Supported fixture" });
    fireEvent.change(nextModel, { target: { value: supported } });
    expect(await screen.findByRole(nextMode === "claude-custom" ? "textbox" : "combobox", { name: "Reasoning effort" })).toHaveProperty("value", "");
  },
);

it("keeps the Account model selector usable when an effort probe fails, ignoring late results for other models", async () => {
  setLocale("en");
  const rows = [{ id: "fixture-one", name: "One" }, { id: "fixture-two", name: "Two" }];
  let resolveFirst!: (value: { id: string; name: string; efforts: string[] }[]) => void;
  const initial = {
    id: "race", name: "Capability fixture", agent: "claude" as const, auth: "claude-account" as const,
    model: rows[0].id, endpoint: "", envKeys: [], claudeEffort: "low" as const, claudeNativeAccountId: teamClaudeFixture,
  };
  const api = {
    listConnections: vi.fn(async () => [initial]),
    claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
    listClaudeNativeAccounts: vi.fn(async () => [{ id: teamClaudeFixture, state: "connected" }]),
    listClaudeNativeModels: vi.fn(async (_account: string, selected?: string) => {
      if (!selected) return rows;
      if (selected === rows[0].id) return new Promise<{id: string; name: string; efforts: string[]}[]>(r => { resolveFirst = r; });
      throw Error("Capability unavailable");
    }),
    saveConnection: vi.fn(async (input: AssistantConnectionInput) => ({ ...input, envKeys: [] })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Capability fixture" }));
  const picker = screen.getByRole("combobox", { name: "Model" });
  await waitFor(() => expect(resolveFirst).toBeTypeOf("function"));
  fireEvent.change(picker, { target: { value: rows[1].id } });
  await waitFor(() => expect(api.listClaudeNativeModels).toHaveBeenCalledWith(teamClaudeFixture, rows[1].id));
  await act(async () => resolveFirst([{ ...rows[0], efforts: ["low"] }]));
  expect(picker).toHaveProperty("value", rows[1].id);
  expect(screen.queryByRole("combobox", { name: "Reasoning effort" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
  expect(api.saveConnection.mock.calls[0][0]).toMatchObject({ model: rows[1].id });
  expect(api.saveConnection.mock.calls[0][0]).not.toHaveProperty("claudeEffort");
});

it.each([true, false])(
  "renaming a Claude Account connection with known unsupported capabilities (%s) never silently loses an unverified choice",
  async (knownUnsupported) => {
    setLocale("en");
    const model = "fixture-only", row = { id: model, name: "Selected model" };
    const api = {
      listConnections: vi.fn(async () => [{ id: "stored-effort", name: "Saved effort", agent: "claude", auth: "claude-account",
        model, claudeEffort: "low", claudeNativeAccountId: teamClaudeFixture, envKeys: [], endpoint: "" }]),
      claudeNativeAccountStatus: vi.fn(async () => ({ state: "signed-out" })),
      listClaudeNativeAccounts: vi.fn(async () => [{ id: teamClaudeFixture, state: "connected" }]),
      listClaudeNativeModels: vi.fn(async (_account: string, selected?: string) => [
        selected && knownUnsupported ? { ...row, efforts: [] } : row,
      ]),
      saveConnection: vi.fn(async (input: AssistantConnectionInput) => ({ ...input, envKeys: [] })),
    };
    vi.stubGlobal("goga", { assistant: api });
    render(<AssistantSettings />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit Saved effort" }));
    await waitFor(() => expect(api.listClaudeNativeModels).toHaveBeenCalledWith(teamClaudeFixture, model));
    expect(screen.queryByRole("combobox", { name: "Reasoning effort" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Connection name" }), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
    await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
    const input = api.saveConnection.mock.calls[0][0];
    if (knownUnsupported) expect(input).not.toHaveProperty("claudeEffort");
    else expect(input.claudeEffort).toBe("low");
  },
);

const customEffortFixture = {
  id: "c0e9e050-4c66-4ac3-a5a1-000000000001", name: "Custom effort fixture", agent: "claude", auth: "claude-custom",
  endpoint: "https://models.example.org/anthropic", model: "glm-5.3[1m]", envKeys: ["ANTHROPIC_API_KEY"],
};
const customEffortField = () => screen.getByRole<HTMLInputElement>("textbox", {name:"Reasoning effort"});

it.each([
  ["no-metadata", /did not report supported levels/i],
  ["failure", /check failed:.*Desktop/i],
  ["absent", undefined],
] as const)("distinguishes %s while offering manual Claude Custom effort", async (state, expected) => {
  setLocale("en");
  const query = vi.fn(async () => {
    if (state === "failure") throw Error("personal synthetic diagnostic that must not be shown");
    return { status: "not-reported" };
  });
  const api = {
    listConnections: vi.fn(async () => [{ ...customEffortFixture, claudeEffort: "xhigh" }]),
    ...(state !== "absent" && { getClaudeCustomEffortCapabilities: query }),
    saveConnection: vi.fn(async (input: AssistantConnectionInput) => ({ ...input, envKeys: [] })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Custom effort fixture" }));
  if (expected) await screen.findByText(expected);
  else expect(screen.queryByText(/not checked yet/i)).toBeNull();
  expect(screen.queryByRole("button", { name: "Check supported levels" })).toBeNull();
  expect(screen.queryByText(/personal synthetic diagnostic/)).toBeNull();
  expect(customEffortField()).toHaveProperty("placeholder", "Claude Code default");
  expect(screen.getByLabelText("Reasoning effort")).toHaveProperty("value", "xhigh");
  fireEvent.change(screen.getByLabelText("Connection name"), { target: { value: "Renamed" } });
  fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledWith(expect.objectContaining({
    name: "Renamed", model: "glm-5.3[1m]", claudeEffort: "xhigh",
  })));
  expect(query).toHaveBeenCalledTimes(state === "absent" ? 0 : 1);
});

it.each([
  [{status:"failed", reason:"http", httpStatus:401}, /check failed:.*401.*(authenticat|key)/i],
  [{status:"failed", reason:"http", httpStatus:404}, /check failed:.*404.*not found/i],
  [{status:"failed", reason:"http", httpStatus:502}, /check failed:.*HTTP 502/i],
  [{status:"failed", reason:"server-error", providerCode:1001}, /check failed:.*server.*1001/i],
  [{status:"failed", reason:"server-error"}, /check failed:.*server returned an error/i],
  [{status:"failed", reason:"network"}, /check failed:.*(connect|reach)/i],
  [{status:"failed", reason:"timeout"}, /check failed:.*time/i],
  [{status:"failed", reason:"invalid-response"}, /check failed:.*invalid/i],
  [{status:"failed", reason:"too-large"}, /check failed:.*too large/i],
] as const)("shows a safe reason without blocking manual entry or requiring a retry: %o", async (failure, expected) => {
  setLocale("en");
  const query = vi.fn().mockResolvedValue(failure);
  const api = { listConnections: vi.fn(async () => [customEffortFixture]), getClaudeCustomEffortCapabilities: query };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Custom effort fixture" }));
  const hint = await screen.findByText(expected);
  const select = screen.getByLabelText("Reasoning effort");
  expect(select.getAttribute("aria-describedby")).toBe(hint.id);
  fireEvent.change(select, { target: { value: "xhigh" } });
  expect(screen.queryByRole("button", { name: "Check supported levels" })).toBeNull();
  expect(select).toHaveProperty("value", "xhigh");
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "some-new-model" } });
  expect(screen.queryByText(expected)).toBeNull();
  expect(query).toHaveBeenCalledTimes(1);
});

it("displays a provider error code in Russian for a Custom model but never embeds the remote message", async () => {
  setLocale("ru");
  const api = {
    listConnections: vi.fn(async () => [customEffortFixture]),
    getClaudeCustomEffortCapabilities: vi.fn(async () => ({
      status:"failed", reason:"server-error", providerCode:1001, message:"PRIVATE_FIXTURE_TEXT",
    })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Редактировать «Custom effort fixture»" }));
  await screen.findByText(/Не удалось проверить уровни: сервер вернул ошибку \(код 1001\)/);
  expect(screen.queryByText(/PRIVATE_FIXTURE_TEXT/)).toBeNull();
  const select = screen.getByLabelText("Уровень рассуждения");
  expect(select).toBeInstanceOf(HTMLInputElement);
});

it("checks only the opened saved target, never the edited draft, and ignores its late reply", async () => {
  setLocale("en");
  let finish!: (result: { status: "known"; levels: string[] }) => void;
  const query = vi.fn((_input: unknown) => new Promise(resolve => { finish = resolve; }));
  const api = { listConnections: vi.fn(async () => [customEffortFixture]), getClaudeCustomEffortCapabilities: query };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Custom effort fixture" }));
  await waitFor(() => expect(query).toHaveBeenCalledExactlyOnceWith({
    endpoint: customEffortFixture.endpoint, model: customEffortFixture.model, connectionId: customEffortFixture.id,
  }));
  expect(screen.queryByRole("button", { name: "Check supported levels" })).toBeNull();
  fireEvent.change(screen.getByLabelText("Model"), { target: { value: "synthetic" } });
  await act(async () => finish({ status: "known", levels: ["medium", "max"] }));
  expect(screen.queryByText(/server-reported levels|checking which levels/i)).toBeNull();
  fireEvent.change(screen.getByLabelText("Model service URL"), { target: { value: "https://other.example.org" } });
  fireEvent.change(screen.getByLabelText("Authentication method"), { target: { value: "bearer" } });
  const key = screen.getByLabelText("Auth token (optional)");
  fireEvent.change(key, { target: { value: "synthetic-token" } });
  fireEvent.blur(key);
  expect(customEffortField().disabled).toBe(false);
  expect(query).toHaveBeenCalledTimes(1);
});

it.each([[], ["low", "medium"]].map(levels => ({levels})))("allows a provider-specific level even if the server does not advertise it ($levels)", async ({levels}) => {
  setLocale("en");
  const api = {
    listConnections: vi.fn(async () => [{ ...customEffortFixture, claudeEffort: "provider.v2" }]),
    getClaudeCustomEffortCapabilities: vi.fn(async () => ({ status: "known", levels })),
    saveConnection: vi.fn(async (input: AssistantConnectionInput) => ({ ...input, envKeys: [] })),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Custom effort fixture" }));
  await screen.findByText(levels.length ? /server-reported levels: low, medium/i : /does not support reasoning effort/i);
  const field = customEffortField();
  expect(field.value).toBe("provider.v2");
  fireEvent.change(field, { target: { value: "Custom_1.2-beta" } });
  const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save connection" });
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  await waitFor(() => expect(api.saveConnection).toHaveBeenCalledOnce());
  expect(api.saveConnection.mock.calls[0][0].claudeEffort).toBe("Custom_1.2-beta");
});

it("shows the token-format error at the Custom effort field and blocks invalid drafts without changing the connection", async () => {
  setLocale("en");
  const api = {listConnections: async () => [customEffortFixture], saveConnection: vi.fn()};
  vi.stubGlobal("goga", {assistant: api});
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", {name:"Edit Custom effort fixture"}));
  const field = customEffortField();
  const save = screen.getByRole<HTMLButtonElement>("button", {name:"Save connection"});
  for (const value of ["two words", " leading", ".initial", "a".repeat(65)]) {
    fireEvent.change(field, {target:{value}});
    expect(field.value).toBe(value);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    const error = screen.getByRole("alert");
    expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(error.id);
    expect(save.disabled).toBe(true);
    fireEvent.submit(save.form!);
    expect(api.saveConnection).not.toHaveBeenCalled();
  }
  fireEvent.change(field, {target:{value:"a".repeat(64)}});
  expect(field.getAttribute("aria-invalid")).toBeNull();
  expect(save.disabled).toBe(false);
});

it("does not reuse a removed saved key or send its reference under a different auth scheme", async () => {
  setLocale("en");
  const query = vi.fn(async (_input: unknown) => ({ status: "not-reported" }));
  const api = { listConnections: vi.fn(async () => [customEffortFixture]), getClaudeCustomEffortCapabilities: query };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit Custom effort fixture" }));
  await screen.findByText(/did not report supported levels/i);
  fireEvent.click(screen.getByRole("button", { name: "Remove saved key" }));
  expect(screen.queryByText(/did not report supported levels/i)).toBeNull();
  fireEvent.change(screen.getByLabelText("Authentication method"), { target: { value: "bearer" } });
  expect(customEffortField().disabled).toBe(false);
  expect(query).toHaveBeenCalledTimes(1);
});

it("saves or clears manual effort without a capability service and without rewriting a custom model name", async () => {
  setLocale("en");
  let current: AssistantConnectionInput = {
    name: customEffortFixture.name, agent: "claude", auth: "claude-custom",
    id: customEffortFixture.id, endpoint: customEffortFixture.endpoint, model: customEffortFixture.model,
  };
  const api = {
    listConnections: vi.fn(async () => [{ ...current, envKeys: [] }]),
    saveConnection: vi.fn(async (input: AssistantConnectionInput) => {
      current = input;
      return { ...input, envKeys: [] };
    }),
  };
  vi.stubGlobal("goga", { assistant: api });
  render(<AssistantSettings />);
  for (const [before, next] of [["", "Vendor-A"], ["Vendor-A", ""]] as const) {
    fireEvent.click(await screen.findByRole("button", { name: "Edit Custom effort fixture" }));
    const effort = screen.getByLabelText("Reasoning effort");
    expect(effort).toHaveProperty("value", before);
    fireEvent.change(effort, { target: { value: next } });
    fireEvent.click(screen.getByRole("button", { name: "Save connection" }));
    await screen.findByRole("button", { name: "Edit Custom effort fixture" });
    expect(current.model).toBe("glm-5.3[1m]");
    if (next) expect(current.claudeEffort).toBe(next);
    else expect(current).not.toHaveProperty("claudeEffort");
  }
});

it("edits and clears a Codex Custom effort without changing credentials or querying a catalogue", async () => {
  setLocale("en");
  let current: AssistantConnectionInput = {
    id:"019a7a96-0000-7000-8000-000000000001",name:"Custom Codex effort",agent:"codex",auth:"codex-custom",
    model:"custom-model",endpoint:"https://model.example.org/v1",
  };
  const api = {listConnections: vi.fn(async () => [{...current,envKeys:["OPENAI_API_KEY"]}]),
    saveConnection:vi.fn(async (input:AssistantConnectionInput) => {
      current=input; return {...current,envKeys:["OPENAI_API_KEY"]};
    }),
    listChatGPTModels:vi.fn(),getClaudeCustomEffortCapabilities:vi.fn(),
  };
  vi.stubGlobal("goga",{assistant:api});
  render(<AssistantSettings/>);
  for(const [before,after] of [["","Deep_2.V-1"],["Deep_2.V-1",""]] as const) {
    fireEvent.click(await screen.findByRole("button",{name:"Edit Custom Codex effort"}));
    const effort=screen.getByRole<HTMLInputElement>("textbox",{name:"Reasoning effort"});
    expect(effort.placeholder).toBe("Default");
    expect(effort.value).toBe(before);
    expect(screen.queryByRole("combobox",{name:"Reasoning effort"})).toBeNull();
    fireEvent.change(effort,{target:{value:after}});
    if(after) {
      fireEvent.change(screen.getByLabelText("Model"),{target:{value:"edited-model"}});
      expect(effort.value).toBe(after);
    }
    fireEvent.click(screen.getByRole("button",{name:"Save connection"}));
    await screen.findByRole("button",{name:"Edit Custom Codex effort"});
    if(after) expect(current.reasoningEffort).toBe(after);
    else expect(current).not.toHaveProperty("reasoningEffort");
    expect(current).not.toHaveProperty("claudeEffort");
    expect(current).not.toHaveProperty("envPatch");
  }
  expect(api.getClaudeCustomEffortCapabilities).not.toHaveBeenCalled();
  expect(api.listChatGPTModels).not.toHaveBeenCalled();
});

it("validates manual Codex Custom effort locally and never leaks it to another connection mode", async () => {
  setLocale("en");
  const row = {id:"019a7a96-0000-7000-8000-000000000001",name:"Codex custom fixture",
    auth:"codex-custom",agent:"codex",model:"custom", endpoint:"https://model.example.org/v1",envKeys:[]};
  const api = {listConnections:async()=>[row],saveConnection:vi.fn()};
  vi.stubGlobal("goga",{assistant:api}); render(<AssistantSettings/>);
  fireEvent.click(await screen.findByRole("button",{name:"Edit Codex custom fixture"}));
  const field=screen.getByRole<HTMLInputElement>("textbox",{name:"Reasoning effort"});
  const save=screen.getByRole<HTMLButtonElement>("button",{name:"Save connection"});
  for(const bad of ["has a space","x".repeat(65)]) {
    fireEvent.change(field,{target:{value:bad}});
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.getAttribute("aria-describedby")).toContain(screen.getByRole("alert").id);
    expect(save.disabled).toBe(true);
    fireEvent.submit(save.form!); expect(api.saveConnection).not.toHaveBeenCalled();
  }
  fireEvent.change(field,{target:{value:"Meticulous"}});
  expect(save.disabled).toBe(false);
  fireEvent.change(screen.getByLabelText("Connection mode"),{target:{value:"api"}});
  expect(screen.queryByRole("textbox",{name:"Reasoning effort"})).toBeNull();
  fireEvent.change(screen.getByLabelText("Connection mode"),{target:{value:"codex-custom"}});
  expect(screen.getByRole<HTMLInputElement>("textbox",{name:"Reasoning effort"}).value).toBe("");
});
