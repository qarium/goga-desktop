// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { ToolbarActions } from "../src/renderer/ToolbarActions";

afterEach(cleanup);

it("orders actions in the DOM, not by caller order or CSS", () => {
  const order = [
    "save", "reset", "assistant", "back", "forward", "definition", "search", "replace",
    "newFile", "newFolder", "edit", "copy", "open", "preview", "settings", "pin",
    "refresh", "connect", "handoff", "checkStatus", "repeatPipeline", "repeatBuild", "stop",
    "markRead", "undoRemove", "remove", "expand", "collapse", "close",
  ];
  const actions = Object.fromEntries([...order].reverse().map(name => [name, <button>{name}</button>]));
  const { container } = render(<ToolbarActions {...actions} />);
  expect([...container.children].map(el => el.textContent)).toEqual(order);
});

it("skips missing slots without placeholders or remounting a focused neighbour", () => {
  const actions = (extra: boolean) => <ToolbarActions
    close={<button>close</button>}
    expand={extra && <button>expand</button>}
    refresh={<button>refresh</button>}
    save={extra && <button disabled>save</button>}
  />;
  const view = render(actions(false));
  const refresh = view.getByText("refresh");
  refresh.focus();
  expect(view.container.childNodes).toHaveLength(2);
  view.rerender(actions(true));
  expect([...view.container.children].map(el => el.textContent)).toEqual(["save", "refresh", "expand", "close"]);
  expect(document.activeElement).toBe(refresh);
  view.rerender(actions(false));
  expect(document.activeElement).toBe(refresh);
  expect(refresh.nextElementSibling).toBe(view.getByText("close"));
});
