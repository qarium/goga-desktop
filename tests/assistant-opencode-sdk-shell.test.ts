import { expect, it, vi } from "vitest";
import { createOpenCodeSdkShell } from "../src/host/assistant/opencode-sdk-shell";

it("executes one approved fixed pipeline check and never arbitrary or stale Bash", async () => {
  const start = "goga pipeline fixture --info";
  let launch!: Parameters<typeof import("../src/host/assistant/opencode-shell").openCodeShellRelay>[0]["launch"];
  const allow = vi.fn();
  const run = vi.fn(async () => ({
    receipt:"{\"operation\":\"pipeline_info\",\"exitCode\":0}",
    shell:{ kind:"completed" as const, stdout:Buffer.from("synthetic stages"), stderr:Buffer.alloc(0), exitCode:0 },
  }));
  const qualify = vi.fn(async () => ({ assertCurrent:async()=>{},identity:"capability-version",run }));
  const scope = new AbortController();
  const shell = await createOpenCodeSdkShell({
    socket:"/not-used/shell.sock", sessionId:()=> "session", lifetime:scope.signal,
    owner:async()=>{},pipelineInfo:{ qualify },
    relay:async (opts) => {
      launch = opts.launch;
      return {path:opts.socketPath,allow,close:async()=>{}};
    },
  });
  const question = (command: string) => ({
    sessionId:"session", toolCall:{toolCallId:"one",kind:"execute" as const,
      rawInput:{ command, workdir:"/lab/project" }},options:[],
  });
  await expect(shell.qualify(question(start + " && printf nope"))).resolves.toBeUndefined();
  await expect(shell.qualify(question("ls"))).resolves.toBeUndefined();
  const consent = await shell.qualify(question(start));
  expect(consent?.label).toBe("shell");
  expect(consent?.bashPreview).toBe("pipeline-info");
  expect(consent).not.toHaveProperty("local");
  expect(consent?.identity).toBe(JSON.stringify(["pipeline-info",start,"capability-version"]));
  expect(run).not.toHaveBeenCalled();
  await expect(launch(start, scope.signal)).rejects.toThrow();
  const approval = await consent!.prepare(scope.signal);
  if (!approval) throw Error("Expected a lease");
  approval.activate();
  expect(allow).toHaveBeenCalledExactlyOnceWith(start);
  await expect(launch("ls",scope.signal)).rejects.toThrow();
  await expect(launch(start,scope.signal)).resolves.toMatchObject({exitCode:0});
  await expect(launch(start,scope.signal)).rejects.toThrow();
  expect(shell.takePipelineInfoReceipt("one")).toContain("pipeline_info");
  expect(shell.takePipelineInfoReceipt("one")).toBeUndefined();
  expect(run).toHaveBeenCalledOnce();
  await shell.close();
});

const request = (command: string, sessionId = "session") => ({
  sessionId, toolCall:{toolCallId:"one",kind:"execute" as const,rawInput:{command,workdir:"/lab/project"}},options:[],
});
const revision = "a".repeat(64), otherRevision = "b".repeat(64);
type Launch = Parameters<typeof import("../src/host/assistant/opencode-shell").openCodeShellRelay>[0]["launch"];

it("binds read-only Bash to the selected revision, then reaps the process and its private input", async () => {
  let host = revision, guest = revision;
  const workspace = {path:"/synthetic-selected-projection",dev:1n,ino:2n};
  const release = vi.fn(async()=>{});
  const pinHostRevision = vi.fn(async (forRevision: string)=>({revision:forRevision,workspace,release}));
  const { EventEmitter } = await import("node:events");
  const { lstat } = await import("node:fs/promises");
  const turn = new AbortController(), connection = new AbortController();
  const child = new EventEmitter() as import("node:child_process").ChildProcessWithoutNullStreams;
  const command = "source ./verify.sh";
  let scratch: string | undefined, launch!: Launch;
  const spawn = vi.fn<typeof import("../src/host/assistant/opencode-shell").spawnReadOnlyOpenCodeShell>(async (w,s,c)=>{
    expect([w,c]).toEqual([workspace,command]);
    expect((await lstat(s)).mode & 0o777).toBe(0o700);
    scratch = s;
    return child;
  });
  const shell = await createOpenCodeSdkShell({
    socket:"/not-used/shell.sock",sessionId:()=> "session",lifetime:turn.signal,owner:async()=>{},
    scoped:{relative:"verify.sh",pinHostRevision,async revisionParity(){return {hostRevision:host,guestRevision:guest};}},
    spawn,
    relay:async opts=>{
      launch=opts.launch;
      return {path:opts.socketPath,allow(){},async close(){connection.abort();child.emit("close",null,"SIGKILL");}};
    },
  });
  expect(await shell.qualify(request(command,"other"))).toBeUndefined();
  const review=await shell.qualify(request(command));
  expect(review).toMatchObject({label:"shell",bashPreview:"command",local:true,identity:JSON.stringify(["local-shell",command,revision])});
  await expect(launch(command,connection.signal)).rejects.toThrow();
  guest=otherRevision;
  expect(await review?.prepare(turn.signal)).toBe(false);
  guest=revision;
  const allowed=await review?.prepare(turn.signal);
  if (!allowed) throw Error("Missing approval");
  allowed.activate();
  host=otherRevision;
  await expect(launch(command,connection.signal)).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
  expect(pinHostRevision).not.toHaveBeenCalled();
  host=revision;
  const again=await (await shell.qualify(request(command)))?.prepare(turn.signal);
  if (!again) throw Error("Missing fresh approval");
  again.activate();
  await expect(launch(command,connection.signal)).resolves.toBe(child);
  await expect(launch(command,connection.signal)).rejects.toThrow();
  expect(pinHostRevision).toHaveBeenCalledOnce();
  expect(spawn).toHaveBeenCalledOnce();
  expect(release).not.toHaveBeenCalled();
  expect(shell.takePipelineInfoReceipt("one")).toBeUndefined();
  await shell.close();
  expect(release).toHaveBeenCalledOnce();
  await expect(lstat(scratch!)).rejects.toHaveProperty("code","ENOENT");
  await expect(shell.qualify(request(command))).resolves.toBeUndefined();
});

it("checks parity of the selected pipeline but does not pin other named pipelines", async () => {
  let guest=revision, launch!: Launch;
  const pinHostRevision=vi.fn();
  const run=vi.fn(async()=>({
    receipt:"verified outcome",shell:{kind:"completed" as const,stdout:Buffer.alloc(0),stderr:Buffer.alloc(0),exitCode:0},
  }));
  const qualify=vi.fn(async()=>({assertCurrent:async()=>{},identity:"capability-version",run}));
  const turn=new AbortController();
  const shell=await createOpenCodeSdkShell({
    socket:"/not-used/shell.sock",sessionId:()=>"session",lifetime:turn.signal,owner:async()=>{},
    pipelineInfo:{qualify},scoped:{relative:".goga/pipelines/fixture.yml",pinHostRevision,
      async revisionParity(){return {hostRevision:revision,guestRevision:guest};}},
    relay:async opts=>{launch=opts.launch;return {path:opts.socketPath,allow(){},async close(){}};},
  });
  const selected="goga pipeline fixture --info";
  guest=otherRevision;
  expect(await shell.qualify(request(selected))).toBeUndefined();
  expect(qualify).not.toHaveBeenCalled();
  expect(await shell.qualify(request("goga pipeline unprojected --info"))).toBeDefined();
  guest=revision;
  const allowed=await (await shell.qualify(request(selected)))?.prepare(turn.signal);
  if (!allowed) throw Error("Missing matching pipeline approval");
  allowed.activate();
  guest=otherRevision;
  await expect(launch(selected,turn.signal)).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
  expect(pinHostRevision).not.toHaveBeenCalled();
  await shell.close();
});

it("offers normal Bash without any selected file, bound to the approved workspace and exact command", async () => {
  const { EventEmitter } = await import("node:events");
  const child = new EventEmitter() as import("node:child_process").ChildProcessWithoutNullStreams;
  const life = new AbortController();
  const connected = new AbortController();
  const workspace = {path:"/test-projected-workspace",dev:1n,ino:2n};
  const command = "rg fixture .goga/pipelines";
  const ripgrep = "/test-sealed-runtime/bin/rg";
  let launch!: Launch;
  let owned = true;
  const allow = vi.fn();
  const spawn = vi.fn<typeof import("../src/host/assistant/opencode-shell").spawnReadOnlyOpenCodeShell>(
    async (root, _scratch, exact, options) => {
      expect(root).toEqual(workspace);
      expect(exact).toBe(command);
      expect(options).toEqual({workspaceUtilities:true,ripgrep});
      return child;
    });
  const shell = await createOpenCodeSdkShell({
    socket:"/not-used/shell.sock",sessionId:()=>"session",lifetime:life.signal,
    owner:async()=>{if(!owned)throw Error("Workspace changed");},
    workspace,ripgrep,spawn,
    relay:async opts=>{launch=opts.launch;return {path:opts.socketPath,allow,
      async close(){connected.abort();child.emit("close",null,"SIGKILL");}};},
  });
  try {
    expect(await shell.qualify(request(command,"other"))).toBeUndefined();
    await expect(shell.qualify(request("goga pipeline fixture --info"))).resolves.toBeUndefined();
    const review = await shell.qualify(request(command));
    expect(review).toMatchObject({label:"shell",detail:command,local:true,identity:JSON.stringify(["local-shell",command,null])});
    await expect(launch(command,connected.signal)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    const first = await review!.prepare(life.signal);
    if (!first) throw Error("Missing scope-bound approval");
    first.activate();
    owned = false;
    await expect(launch(command,connected.signal)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    owned = true;
    const fresh = await (await shell.qualify(request(command)))!.prepare(life.signal);
    if (!fresh) throw Error("Missing fresh approval");
    fresh.activate();
    await expect(launch("ls /outside",connected.signal)).rejects.toThrow();
    await expect(launch(command,connected.signal)).resolves.toBe(child);
    await expect(launch(command,connected.signal)).rejects.toThrow();
    expect(spawn).toHaveBeenCalledOnce();
  } finally { await shell.close(); }
});
