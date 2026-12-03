import { readFile, stat } from "node:fs/promises";
import { expect, it } from "vitest";
import { createSelectedOpenCodeShell } from "../src/host/assistant/opencode-selected-shell";
const file=".goga/pipelines/check.yml";
it("pins only matching saved bytes and refuses an outdated version after a file changes", async () => {
  let saved="version 1\n", guest=saved;
  const ctrl=new AbortController();
  const scope={id:"fixture",cwd:"/lab/project" as const};
  const shell=createSelectedOpenCodeShell(file,{async saved(){return saved;},async guest(){return guest;}});
  const before=await shell.revisionParity(scope,ctrl.signal);
  expect(before!.hostRevision).toBe(before!.guestRevision);
  const locked=await shell.pinHostRevision(before!.hostRevision,ctrl.signal);
  expect(locked).toBeTruthy();
  try {
    expect(await readFile(locked!.workspace.path+"/"+file,"utf8")).toBe(saved);
    expect((await stat(locked!.workspace.path+"/"+file)).mode&0o777).toBe(0o400);
    saved="version 2\n";
    expect((await shell.revisionParity(scope,ctrl.signal))!.hostRevision).not.toBe(before!.guestRevision);
    expect(await shell.pinHostRevision(before!.hostRevision,ctrl.signal)).toBeUndefined();
    expect(await readFile(locked!.workspace.path+"/"+file,"utf8")).toBe("version 1\n");
    guest=saved;
    expect((await shell.revisionParity(scope,ctrl.signal))!.hostRevision).toBe((await shell.revisionParity(scope,ctrl.signal))!.guestRevision);
  } finally { await locked?.release(); }
  await expect(readFile(locked!.workspace.path+"/"+file)).rejects.toThrow();
});
