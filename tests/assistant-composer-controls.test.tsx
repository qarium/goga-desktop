// @vitest-environment jsdom
import React, { useRef, useState } from "react";
import { SkillCommandInput } from "../src/renderer/assistant/SkillCommandInput";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  assistantComposerKey,
  AssistantQueuePanel,
  AssistantSendControls,
} from "../src/renderer/assistant/ComposerControls";
import { setLocale } from "../src/shared/i18n";

beforeEach(() => setLocale("en"));
afterEach(cleanup);

it("maps Enter to send, including modifier aliases, without breaking newlines", () => {
  expect(assistantComposerKey({ key: "Enter" })).toBe("send");
  expect(assistantComposerKey({ key: "Enter", metaKey: true })).toBe("send");
  expect(assistantComposerKey({ key: "Enter", ctrlKey: true })).toBe("send");
  expect(
    assistantComposerKey({ key: "Enter", shiftKey: true }),
  ).toBeUndefined();
  expect(
    assistantComposerKey({ key: "Enter", shiftKey: true, metaKey: true }),
  ).toBeUndefined();
  expect(assistantComposerKey({ key: "Enter", altKey: true })).toBeUndefined();
});

it("does not submit on a repeated, prevented, or IME composition key", () => {
  expect(assistantComposerKey({ key: "Enter", repeat: true })).toBe("suppress");
  expect(
    assistantComposerKey({ key: "Enter", defaultPrevented: true }),
  ).toBeUndefined();
  expect(
    assistantComposerKey({ key: "Enter", isComposing: true }),
  ).toBeUndefined();
  expect(
    assistantComposerKey({ key: "Enter", nativeEvent: { isComposing: true } }),
  ).toBeUndefined();
  expect(
    assistantComposerKey({ key: "Enter", nativeEvent: { keyCode: 229 } }),
  ).toBeUndefined();
  expect(
    assistantComposerKey({ key: "Escape", nativeEvent: { isComposing: true } }),
  ).toBeUndefined();
});

it("recognizes only plain Escape and Tab for contextual controls", () => {
  expect(assistantComposerKey({ key: "Escape" })).toBe("stop");
  expect(assistantComposerKey({ key: "Escape", altKey: true })).toBeUndefined();
  expect(assistantComposerKey({ key: "Tab" })).toBe("suggest");
  expect(assistantComposerKey({ key: "Tab", shiftKey: true })).toBeUndefined();
  expect(assistantComposerKey({ key: "Tab", ctrlKey: true })).toBeUndefined();
});

it("uses an icon-only primary send button and shows separate Stop and queue actions", () => {
  const onSend = vi.fn();
  const onStop = vi.fn();
  const common = {
    canSend: true,
    prepare: false,
    descriptionId: "share-hint",
    onSend,
    onStop,
  };
  const { rerender } = render(
    <AssistantSendControls
      {...common}
      sending={false}
      stopping={false}
      queued={false}
    />,
  );
  const send = screen.getByRole("button", { name: "Send" });
  expect(send.textContent).toBe("");
  expect(send.classList.contains("primary")).toBe(true);
  expect(send.getAttribute("aria-describedby")).toBe("share-hint");
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  fireEvent.click(send);
  rerender(
    <AssistantSendControls {...common} sending stopping={false} queued />,
  );
  const enqueue = screen.getByRole("button", { name: "Add to queue" });
  expect(enqueue.textContent).toBe("");
  fireEvent.click(enqueue);
  fireEvent.click(screen.getByRole("button", { name: "Stop" }));
  expect(onSend).toHaveBeenCalledTimes(2);
  expect(onStop).toHaveBeenCalledOnce();
  rerender(<AssistantSendControls {...common} sending stopping queued />);
  const stopping = screen.getByRole("button", { name: "Stop" });
  expect(stopping).toHaveProperty("disabled", true);
  expect(stopping.getAttribute("aria-busy")).toBe("true");
  expect(screen.getByRole("status").textContent).toBe("Stopping…");
});

it("shows the prepare action without bypassing its disabled state", () => {
  const onSend = vi.fn();
  render(
    <AssistantSendControls
      sending={false}
      stopping={false}
      canSend={false}
      prepare
      queued={false}
      onStop={vi.fn()}
      onSend={onSend}
    />,
  );
  const prepare = screen.getByRole("button", {
    name: "Prepare sources for review",
  });
  expect(prepare).toHaveProperty("disabled", true);
  fireEvent.click(prepare);
  expect(onSend).not.toHaveBeenCalled();
});

it("does not flash a tooltip across the window on quick Send, Queue, or Stop clicks", () => {
  vi.useFakeTimers();
  try {
    const onSend = vi.fn(), onStop = vi.fn();
    const props = {canSend:true, prepare:false, stopping:false, onSend, onStop};
    const {rerender} = render(<AssistantSendControls {...props} sending={false} queued={false} />);
    const clickWithoutFlash = (name: string) => {
      const control = screen.getByRole("button", {name});
      fireEvent.mouseEnter(control);
      act(() => vi.advanceTimersByTime(60));
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.pointerDown(control);
      fireEvent.focus(control);
      expect(screen.queryByRole("tooltip")).toBeNull();
      fireEvent.click(control);
      act(() => vi.advanceTimersByTime(1000));
      expect(screen.queryByRole("tooltip")).toBeNull();
    };
    clickWithoutFlash("Send");
    rerender(<AssistantSendControls {...props} sending queued />);
    clickWithoutFlash("Add to queue");
    clickWithoutFlash("Stop");
    expect(onSend).toHaveBeenCalledTimes(2);
    expect(onStop).toHaveBeenCalledOnce();

    const stop = screen.getByRole("button", {name:"Stop"});
    fireEvent.mouseEnter(stop);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("tooltip").textContent).toBe("Stop");
    fireEvent.mouseLeave(stop);
    act(() => vi.advanceTimersByTime(1000));
    fireEvent.focus(stop);
    act(() => vi.advanceTimersByTime(1000));
    expect(screen.getByRole("tooltip").textContent).toBe("Stop");
  } finally {
    vi.useRealTimers();
  }
});

it("shows paused FIFO previews and allows removing messages or explicitly resuming", () => {
  const onRemove = vi.fn();
  const onResume = vi.fn();
  const items = [
    { id: "first", text: "first prompt" },
    { id: "second", text: "second prompt" },
  ];
  const { rerender } = render(
    <AssistantQueuePanel
      items={items}
      paused
      busy
      onRemove={onRemove}
      onResume={onResume}
    />,
  );
  expect(screen.getByRole("region", { name: "Message queue" })).toBeTruthy();
  expect(screen.getByText("Queued messages · 2")).toBeTruthy();
  expect(screen.getAllByRole("listitem").map((row) => row.textContent)).toEqual(
    ["first prompt", "second prompt"],
  );
  expect(screen.getByText("Paused")).toBeTruthy();
  const resume = screen.getByRole("button", { name: "Resume queue" });
  expect(resume).toHaveProperty("disabled", true);
  fireEvent.click(
    screen.getByRole("button", { name: "Remove queued message 2" }),
  );
  expect(onRemove).toHaveBeenCalledWith("second");
  rerender(
    <AssistantQueuePanel
      items={items}
      paused
      busy={false}
      onRemove={onRemove}
      onResume={onResume}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Resume queue" }));
  expect(onResume).toHaveBeenCalledOnce();
  rerender(
    <AssistantQueuePanel
      items={[]}
      paused={false}
      busy={false}
      onRemove={onRemove}
      onResume={onResume}
    />,
  );
  expect(screen.queryByRole("region", { name: "Message queue" })).toBeNull();
});

it("uses the Russian labels for the compact buttons and queue", () => {
  setLocale("ru");
  render(
    <>
      <AssistantSendControls
        sending={false}
        stopping={false}
        canSend
        prepare={false}
        queued={false}
        onStop={vi.fn()}
        onSend={vi.fn()}
      />
      <AssistantQueuePanel
        items={[{ id: "one", text: "тест" }]}
        paused={false}
        busy={false}
        onRemove={vi.fn()}
        onResume={vi.fn()}
      />
    </>,
  );
  expect(screen.getByRole("button", { name: "Отправить" })).toBeTruthy();
  expect(screen.getByText("В очереди · 1")).toBeTruthy();
});


const skills = [
  {command:"/team:review",label:"review",folder:"Team"},
  {command:"/юристы:ревью",label:"ревью",folder:"Юристы"},
];
function SkillInputFixture({fallback}: {fallback:(e: React.KeyboardEvent<HTMLTextAreaElement>) => void}) {
  const ref=useRef<HTMLTextAreaElement>(null), [text,edit]=useState("");
  return <SkillCommandInput inputRef={ref} chatKey="current" commands={skills} disabled={false} value={text} placeholder="" onEdit={edit} onKeyDown={fallback}/>;
}
it("filters qualified skills, supports Tab and click, and preserves indentation and ordinary input shortcuts", () => {
  const fallback=vi.fn(); render(<SkillInputFixture fallback={fallback}/>);
  const box=screen.getByRole<HTMLTextAreaElement>("textbox");fireEvent.focus(box);
  const type=(value:string)=>fireEvent.change(box,{target:{value}});
  type("  /ре");fireEvent.keyDown(box,{key:"Tab"});
  expect(box.value).toBe("  /юристы:ревью ");expect(fallback).not.toHaveBeenCalled();
  type("/team:re");const row=screen.getByRole("option");
  expect(box.getAttribute("aria-activedescendant")).toBe(row.id);
  fireEvent.mouseDown(row);fireEvent.click(row);expect(box.value).toBe("/team:review ");
  type("/");fireEvent.keyDown(box,{key:"Escape"});expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.keyDown(box,{key:"Enter"});expect(fallback).toHaveBeenCalledTimes(1);
  for(const value of ["https://host/review","/tmp/review","./review","//review","See /review","/team:review details","    /rev","\t/rev","/missing","/rev\n"]) {
    type(value);expect(screen.queryByRole("listbox")).toBeNull();
  }
  type("/rev");fireEvent.keyDown(box,{key:"Enter",shiftKey:true});
  expect(box.value).toBe("/rev");expect(fallback).toHaveBeenCalledTimes(2);
  fireEvent.compositionStart(box);expect(screen.queryByRole("listbox")).toBeNull();
  fireEvent.keyDown(box,{key:"Enter"});expect(fallback).toHaveBeenCalledTimes(2);
  fireEvent.compositionEnd(box);expect(screen.getByRole("listbox")).toBeTruthy();
  fireEvent.keyDown(box,{key:"Enter",keyCode:229});
  expect(box.value).toBe("/rev");expect(fallback).toHaveBeenCalledTimes(2);
});
