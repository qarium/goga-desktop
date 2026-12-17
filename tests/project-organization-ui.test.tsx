// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useProjectOrganization } from "../src/renderer/useProjectOrganization";
import { organizationKey } from "../src/renderer/project-organization-preferences";
const saved = {
  schemaVersion: 1,
  groups: [
    { id: "g", name: "Работа", collapsed: true, projectIds: ["a", "b"] },
  ],
  ungroupedProjectIds: [],
};
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("honors a late merged catalog without turning pending [] into removals", () => {
  localStorage.setItem(organizationKey, JSON.stringify(saved));
  const writes = vi.spyOn(Storage.prototype, "setItem");
  const view = renderHook(
    ({ ids, ready }: { ids: string[]; ready: boolean }) =>
      useProjectOrganization(
        ids.map((id) => ({ id })),
        ready,
      ),
    { initialProps: { ids: [] as string[], ready: false } },
  );
  view.rerender({ ids: ["c"], ready: false });
  expect(view.result.current.organization.groups[0].projectIds).toEqual([
    "a",
    "b",
  ]);
  expect(writes).not.toHaveBeenCalled();
  view.rerender({ ids: ["b", "c"], ready: true });
  expect(view.result.current.organization.groups[0].projectIds).toEqual(["b"]);
  expect(view.result.current.organization.ungroupedProjectIds).toEqual(["c"]);
  expect(writes).toHaveBeenCalledTimes(1);
  view.rerender({ ids: ["b", "c", "a"], ready: true });
  expect(view.result.current.organization.ungroupedProjectIds).toEqual([
    "c",
    "a",
  ]);
});
it("reads the current preference on a storage event, not a stale event payload", () => {
  const view = renderHook(() =>
    useProjectOrganization([{ id: "a" }, { id: "b" }], true),
  );
  localStorage.setItem(organizationKey, JSON.stringify(saved));
  act(() => {
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: organizationKey,
        newValue: "stale event",
      }),
    );
  });
  expect(view.result.current.organization.groups[0]).toEqual(saved.groups[0]);
  expect(view.result.current.issue).toBeNull();
});

it("syncs membership, not presentation, and only dissolves links for an actual group deletion", async () => {
  const syncEnvironmentGroups = vi.fn(async (_groups: unknown) => {});
  vi.stubGlobal("goga", {syncEnvironmentGroups});
  try {
    localStorage.setItem(organizationKey, JSON.stringify(saved));
    const view = renderHook(({ready}) => useProjectOrganization([{id:"a"},{id:"b"}],ready),
      {initialProps:{ready:false}});
    expect(syncEnvironmentGroups).not.toHaveBeenCalled();
    await act(async () => view.rerender({ready:true}));
    expect(syncEnvironmentGroups).toHaveBeenCalledExactlyOnceWith([{id:"g",projectIds:["a","b"]}]);
    const revision = view.result.current.sharedEnvironmentRevision;
    const dispatch = view.result.current.dispatch;
    act(() => dispatch({type:"setCollapsed", id:"g", collapsed:false}));
    act(() => dispatch({type:"renameGroup", id:"g", name:"Team"}));
    act(() => dispatch({type:"moveProject", id:"a", groupId:"g", anchor:"b", side:"after"}));
    expect(syncEnvironmentGroups).toHaveBeenCalledTimes(1);
    await act(async () => dispatch({type:"moveProject", id:"a",groupId:null}));
    expect(syncEnvironmentGroups).toHaveBeenLastCalledWith([{id:"g",projectIds:["b"]}]);
    expect(view.result.current.sharedEnvironmentRevision).toBeGreaterThan(revision);
    await act(async () => dispatch({type:"dissolveGroup",id:"g"}));
    expect(syncEnvironmentGroups).toHaveBeenLastCalledWith([]);
    await act(async () => {
      localStorage.removeItem(organizationKey);
      window.dispatchEvent(new StorageEvent("storage", {key:organizationKey}));
    });
    expect(syncEnvironmentGroups).toHaveBeenLastCalledWith(null);
    localStorage.setItem(organizationKey, "{invalid");
    await act(async () => {
      window.dispatchEvent(new StorageEvent("storage", {key:organizationKey}));
    });
    expect(view.result.current.issue?.kind).toBe("protected");
    expect(syncEnvironmentGroups).toHaveBeenLastCalledWith(null);
  } finally {
    vi.unstubAllGlobals();
  }
});
