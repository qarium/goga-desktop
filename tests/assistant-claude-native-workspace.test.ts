import { afterEach, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, lstat, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { prepareClaudeNativeWorkspace } from "../src/host/assistant/claude-native-workspace";
import { claudeDemoInstructions } from "../src/host/assistant/demo-access";

const roots: string[] = [];
const exec = promisify(execFile);
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })));
});
async function fixture() {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "claude-stock-test-"));
  roots.push(root);
  const account = { home: path.join(root,"home"), configDirectory: path.join(root,"home","account"), username:"synthetic" };
  const cwd = path.join(root, "project"), runtime = path.join(root, "runtime");
  await Promise.all([mkdir(cwd), mkdir(runtime), mkdir(account.configDirectory, {recursive:true})]);
  const { dev, ino } = await lstat(cwd, { bigint: true });
  const runner = path.join(root,"stock-shell.cjs");
  const host = { executable: process.execPath, runner };
  const workspace = { workdir:{ path:cwd, dev, ino }, env:{ HOME:account.home,
    PATH:"/usr/bin:/bin", GD_GOGA_BIN:"/usr/bin/true", PROJECT_TOKEN:"canary-native-stock",
    ANTHROPIC_API_KEY:"auth-must-not-inherit", LD_PRELOAD:"untrusted-supplied",
    GD_FAKE:"spoofed" }, secrets:["canary-native-stock"], plan:false, autonomous:false };
  return { account, host, workspace, runtime };
}

it("disables native Claude commit attribution without changing PR attribution or Git authorship", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const {options,env} = await prepareClaudeNativeWorkspace(workspace,account,runtime,host);
  expect(options.settings).toHaveProperty("attribution", {commit:""});
  expect(env).not.toHaveProperty("GIT_AUTHOR_NAME");
  expect(env).not.toHaveProperty("GIT_AUTHOR_EMAIL");
});

it("registers native file, Bash and question tools without supplying tool credentials", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const prepared = await prepareClaudeNativeWorkspace(workspace, account, runtime, host);
  expect(prepared.options.tools).toEqual(expect.arrayContaining(["Bash","Read","Glob","Grep","Edit","Write","AskUserQuestion","Skill"]));
  expect(prepared.options.settings.permissions).toMatchObject({
    defaultMode:"default", ask:expect.arrayContaining(["Bash","Edit","Write"]),
    deny:expect.arrayContaining([`Read(/${account.configDirectory}/**)`,`Edit(/${account.configDirectory}/**)`]),
  });
  expect(prepared.options.settings.sandbox).toMatchObject({
    enabled:true, failIfUnavailable:true, allowUnsandboxedCommands:false,autoAllowBashIfSandboxed:false,
    credentials: {files:expect.arrayContaining([{path:account.configDirectory,mode:"deny"}]),
      envVars:expect.arrayContaining([{name:"CLAUDE_CONFIG_DIR",mode:"deny"},{name:"ANTHROPIC_API_KEY",mode:"deny"}])},
  });
  expect(JSON.stringify(prepared.options)).not.toContain("canary-native-stock");
  expect(JSON.stringify(prepared.env)).not.toContain("auth-must-not-inherit");
  expect(JSON.stringify(prepared.env)).not.toContain("spoofed");
  expect(JSON.stringify(prepared.env)).not.toContain("untrusted-supplied");
  expect((await readFile(prepared.env.CLAUDE_CODE_SHELL_PREFIX,"utf8"))).not.toContain("canary-native-stock");
  expect((await lstat(prepared.env.CLAUDE_CODE_SHELL_PREFIX)).mode & 0o777).toBe(0o500);
});

it("protects the Desktop settings directory for every project, even with a separate app data directory", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const directory = path.join(account.home, ".goga", "desktop", "settings");
  const prepared = await prepareClaudeNativeWorkspace(workspace, account, runtime, host, path.join(runtime, "data"));
  expect(prepared.options.settings.sandbox.credentials.files).toContainEqual({ path: directory, mode: "deny" });
  expect(prepared.options.settings.permissions.deny).toContain(`Read(/${directory}/**)`);
});

it("preserves Bash in Plan while forbidding workspace writes and not supplying the live show", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const prepared = await prepareClaudeNativeWorkspace({...workspace,plan:true,autonomous:true,
    demo:{endpoint:"ws://127.0.0.1:45123/devtools/browser/" + "a".repeat(48),port:45123,playwright:"/bundled/playwright.cjs",node:host.executable},
  },account,runtime,host);
  expect(prepared.options.tools).toContain("Bash");
  expect(prepared.options.tools).not.toContain("Write");
  expect(prepared.options.tools).not.toContain("Edit");
  expect(prepared.options.tools).not.toContain("AskUserQuestion");
  expect(prepared.options.settings.sandbox.filesystem?.denyWrite).toEqual(expect.arrayContaining([workspace.workdir.path]));
  expect(prepared.options.settings.sandbox.network).toMatchObject({allowedDomains:[],strictAllowlist:true,allowLocalBinding:false});
  expect(JSON.stringify(prepared.env)).not.toContain("45123");
});

it("runs the trusted native Bash prefix and masks a split output before capture, retaining the real exit code", async () => {
  const {account,host,workspace,runtime} = await fixture();
  await build({entryPoints:["src/native/claude-stock-shell.ts"],outfile:host.runner,bundle:true,platform:"node",format:"cjs"});
  const prepared = await prepareClaudeNativeWorkspace(workspace,account,runtime,host);
  const command = [
    'printf "cwd=%s path=%s auth=%s config=%s launcher=%s\\n" "$PWD" "$GD_GOGA_BIN" "${ANTHROPIC_API_KEY:-absent}" "${CLAUDE_CONFIG_DIR:-absent}" "${GOGA_CLAUDE_STOCK_SHELL:-absent}"',
    'printf "%s" "${PROJECT_TOKEN:0:10}"',
    'sleep 0.05',
    'printf "%s\\n" "${PROJECT_TOKEN:10}" >&2',
    'printf "%s\\n" "$HTTP_PROXY"',
    'auth="${HTTP_PROXY#*://}"; auth="${auth%%@*}"; printf "%s\\n" "${auth#*:}"',
    'exit 7',
  ].join("\n");
  try {
    await exec(prepared.env.CLAUDE_CODE_SHELL_PREFIX,[command],{
      cwd:workspace.workdir.path,env:{...prepared.env,HOME:account.home,
        PATH:"/usr/bin:/bin",HTTP_PROXY:"http://proxy-agent:synthetic-proxy-password@127.0.0.1:35123/",ANTHROPIC_API_KEY:"direct-vendor-secret",CLAUDE_CONFIG_DIR:account.configDirectory},
    });
    throw Error("the fixture must exit with code 7");
  } catch (failure) {
    expect(failure).toMatchObject({code:7,
      stdout:`cwd=${workspace.workdir.path} path=/usr/bin/true auth=absent config=absent launcher=absent\n[redacted]\n[redacted]\n[redacted]\n`,
      stderr:"",
    });
  }
});

it("runs Account Bash heredocs with Claude's private zsh temp prefix, never one supplied by the project", async () => {
  const {account,host,workspace,runtime} = await fixture();
  await build({entryPoints:["src/native/claude-stock-shell.ts"],outfile:host.runner,bundle:true,platform:"node",format:"cjs"});
  const scratch = await mkdtemp(path.join(runtime,"shell temp "));
  const vendorPrefix = path.join(scratch,"zsh");
  const prepared = await prepareClaudeNativeWorkspace({...workspace,
    env:{...workspace.env,TMPPREFIX:path.join(runtime,"not-created","zsh")}},account,runtime,host);
  const options = {cwd:workspace.workdir.path,env:{...prepared.env,PATH:"/usr/bin:/bin",TMPDIR:runtime}};
  const command = [
    'printf "%s\\n" "$TMPPREFIX"',
    `"${host.executable}" <<'NODE'`,
    "//" + "x".repeat(20 * 1024),
    'console.log("script received: $literal")',
    "NODE",
  ].join("\n");
  const {stdout} = await exec(prepared.env.CLAUDE_CODE_SHELL_PREFIX,[command],{
    ...options,env:{...options.env,TMPPREFIX:vendorPrefix},
  });
  expect(stdout).toBe(vendorPrefix+"\nscript received: $literal\n");
  const fallback = await exec(prepared.env.CLAUDE_CODE_SHELL_PREFIX,['print -r -- "$TMPPREFIX"'],options);
  const unconfigured = await exec("/bin/zsh",["-f","-c",'print -r -- "$TMPPREFIX"'],{env:{TMPDIR:runtime}});
  expect(fallback.stdout).toBe(unconfigured.stdout);
  expect(await readdir(scratch)).toEqual([]);
  expect(await readdir(workspace.workdir.path)).toEqual([]);
});

it("limits the vendor native network to the selected Desktop show and keeps its capability shell-only", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const token = "1".repeat(48);
  const demo = {endpoint:`ws://127.0.0.1:45123/devtools/browser/${token}`,port:45123,
    playwright:"/bundled/playwright-core/index.js",node:host.executable};
  const prepared = await prepareClaudeNativeWorkspace({...workspace,demo},account,runtime,host);
  expect(prepared.options.settings.sandbox.network).toEqual({
    allowedDomains:["127.0.0.1:45123"],strictAllowlist:true,allowLocalBinding:false,
  });
  expect(JSON.stringify(prepared.options)).not.toContain(token);
  expect(prepared.env).not.toHaveProperty("GD_DEMO_CDP");
  expect(JSON.parse(prepared.env.GOGA_CLAUDE_STOCK_SHELL)).toMatchObject({
    env:{GD_DEMO_CDP:demo.endpoint,GD_PLAYWRIGHT_CORE:demo.playwright,GD_DEMO_TRANSPORT:"proxy",
      GD_PLAYWRIGHT_NODE:host.executable,GD_PLAYWRIGHT_CONNECT:path.join(path.dirname(host.runner),"claude-stock-demo.cjs")},
    values:expect.arrayContaining([demo.endpoint,token]),
  });
});

it.each(["live", "plan", "none"] as const)("uses only the shipped Claude demo client in Custom native Bash: %s", async state => {
  const {account,host,workspace,runtime} = await fixture();
  const demo = {endpoint:"ws://127.0.0.1:45123/devtools/browser/" + "a".repeat(48),port:45123,
    playwright:"/bundled/playwright-core/index.js",node:host.executable};
  const prepared = await prepareClaudeNativeWorkspace({...workspace,plan:state === "plan",
    demo:state === "none" ? undefined : demo,env:{...workspace.env,GD_PLAYWRIGHT_CONNECT:"/project/untrusted.cjs"}},
  account,runtime,undefined);
  expect(prepared.env).not.toHaveProperty("CLAUDE_CODE_SHELL_PREFIX");
  expect(prepared.options.settings.sandbox.network).toEqual({
    allowedDomains:state === "live" ? ["127.0.0.1:45123"] : [],strictAllowlist:true,allowLocalBinding:false,
  });
  expect(prepared.options.settings.sandbox.credentials.envVars).toEqual(expect.arrayContaining(
    ["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","ANTHROPIC_BASE_URL","ANTHROPIC_API_KEY"].map(name => ({name,mode:"deny"}))));
  if (state === "live") {
    const guidance = claudeDemoInstructions(demo, false);
    expect(guidance).toContain("connectClaudeDemo");
    expect(guidance).toContain("Omit allowed_domains");
    expect(guidance).not.toContain(demo.endpoint);
    expect(guidance).not.toContain("chromium.connectOverCDP");
    expect(prepared.env.GD_PLAYWRIGHT_CONNECT).toMatch(/^\/.*\/claude-stock-demo\.cjs$/);
    expect(prepared.env.GD_DEMO_CDP).toBe(demo.endpoint);
    expect(prepared.env.GD_DEMO_TRANSPORT).toBe("proxy");
  } else {
    const reason = claudeDemoInstructions(state === "none" ? undefined : demo, state === "plan", "not-open");
    expect(reason).toContain(state === "plan" ? "Plan" : "Start demonstration");
    expect(reason).not.toContain(demo.endpoint);
    expect(reason).not.toContain("connectClaudeDemo");
    expect(prepared.env).not.toHaveProperty("GD_PLAYWRIGHT_CONNECT");
    expect(prepared.env).not.toHaveProperty("GD_DEMO_CDP");
    expect(prepared.env).not.toHaveProperty("GD_DEMO_TRANSPORT");
  }
});

it("routes the mode-authorized shell to its issued local show, not the SDK proxy or a project setting", async () => {
  const {account,host,workspace,runtime}=await fixture();
  const demo={endpoint:"ws://127.0.0.1:45123/devtools/browser/"+"b".repeat(48),port:45123,
    playwright:"/bundled/playwright-core/index.js",node:host.executable};
  const prepared=await prepareClaudeNativeWorkspace({...workspace,demo,reviewedShell:true,
    env:{...workspace.env,GD_DEMO_TRANSPORT:"proxy",HTTP_PROXY:"http://localhost:10000"}},account,runtime,host);
  const shell=JSON.parse(prepared.env.GOGA_CLAUDE_STOCK_SHELL).env;
  expect(shell).toMatchObject({GD_DEMO_TRANSPORT:"direct",GD_DEMO_CDP:demo.endpoint});
  expect(shell).not.toHaveProperty("HTTP_PROXY");
  expect(prepared.env).not.toHaveProperty("GD_DEMO_TRANSPORT");
});

it("uses exactly the assigned demo transport and never falls back after a denial", async () => {
  const {runtime}=await fixture(), client=path.join(runtime,"demo-client.cjs");
  await build({entryPoints:["src/native/claude-stock-demo.ts"],outfile:client,bundle:true,platform:"node",format:"cjs"});
  const server=createServer(), proxy=createServer();
  const paths:string[]=[]; let proxyRequests=0;
  server.on("upgrade",(req,socket)=>{paths.push(req.url!);socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");});
  proxy.on("connect",(_req,socket)=>{proxyRequests++;socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");});
  const bind=(s:typeof server)=>new Promise<number>((resolve,reject)=>{
    s.once("error",reject).listen(0,"127.0.0.1",()=>resolve((s.address() as {port:number}).port));
  });
  try {
    const port=await bind(server), proxyPort=await bind(proxy);
    const capabilityPath="/devtools/browser/"+"a".repeat(48);
    const endpoint="ws://127.0.0.1:"+port+capabilityPath;
    const proxyUri="http://fixture:private@127.0.0.1:"+proxyPort;
    const request=async(transport:string,proxy:string,cdp=endpoint)=>(await exec(process.execPath,["-e",
      "require(process.env.DEMO_CLIENT).connectClaudeDemo().catch(e=>console.log(e.message))"],{
      env:{DEMO_CLIENT:client,GD_DEMO_TRANSPORT:transport,GD_DEMO_CDP:cdp,HTTP_PROXY:proxy,
        GD_PLAYWRIGHT_CORE:createRequire(import.meta.url).resolve("playwright-core")}})).stdout;
    const directError=await request("direct","");
    expect(paths).toEqual([capabilityPath]); expect(proxyRequests).toBe(0);
    expect(await request("direct",proxyUri)).toBe(directError);
    expect(paths).toEqual([capabilityPath,capabilityPath]); expect(proxyRequests).toBe(0);
    const proxyError=await request("proxy",proxyUri);
    expect(proxyRequests).toBe(1); expect(paths).toHaveLength(2);
    const missingProxy=await request("proxy","");
    expect(missingProxy).toMatch(/proxy/i);
    for (const error of [directError,proxyError,missingProxy,await request("",""),
        await request("direct","",endpoint.replace("127.0.0.1","localhost"))]) {
      expect(error).not.toContain(capabilityPath); expect(error).not.toContain(String(port));
      expect(error).not.toContain("private");
    }
    expect(proxyRequests).toBe(1); expect(paths).toHaveLength(2);
  } finally {
    await Promise.all([server,proxy].map(s=>s.listening?new Promise<void>(r=>s.close(()=>r())):undefined));
  }
});

it("gives Custom's native Bash the configured project PATH without changing the provider process environment", async () => {
  const {account,workspace,runtime} = await fixture();
  const bin = path.join(workspace.workdir.path, "project's bin");
  const goga = path.join(workspace.workdir.path, "fixture-goga"), docker = path.join(bin, "docker");
  await mkdir(bin);
  await writeFile(docker, '#!/bin/sh\nprintf "%s\\n" "fixture:$*"\n', {mode:0o500});
  // Resolve first, so the regression test can never accidentally run a system Docker.
  await writeFile(goga, `#!/bin/sh\n[ "$(command -v docker)" = "${docker}" ] || exit 89\nexec docker "$@"\n`, {mode:0o500});
  const prepared = await prepareClaudeNativeWorkspace({...workspace,env:{...workspace.env,PATH:bin + ":/usr/bin:/bin",
    GD_GOGA_BIN:goga,CLAUDE_ENV_FILE:"/untrusted/project-settings.sh"}},account,runtime,undefined);
  expect(prepared.env.PATH).toBeUndefined();
  expect(prepared.env.CLAUDE_CODE_SHELL_PREFIX).toBeUndefined();
  const file = prepared.env.CLAUDE_ENV_FILE;
  expect(path.dirname(file ?? "")).toBe(runtime);
  expect(prepared.options.settings.sandbox.filesystem.denyWrite).toContain(file);
  expect((await lstat(file)).mode & 0o777).toBe(0o400);
  expect(await readFile(file, "utf8")).not.toContain(workspace.secrets[0]);
  const {stdout} = await exec("/bin/zsh", ["-f", "-c",
    'source "$CLAUDE_ENV_FILE"; "$GD_GOGA_BIN" pipeline postmortems:review --info'], {
    cwd:workspace.workdir.path, env:{...prepared.env, PATH:"/usr/bin:/bin"},
  });
  expect(stdout).toBe("fixture:pipeline postmortems:review --info\n");
});

it("does not write an explicitly secret PATH to the Bash startup file", async () => {
  const {account,workspace,runtime} = await fixture();
  const prepared = await prepareClaudeNativeWorkspace({...workspace,env:{...workspace.env,
    PATH:"/fixture/"+workspace.secrets[0]+":/bin"}},account,runtime,undefined);
  expect(prepared.env.PATH).toBeUndefined();
  expect(prepared.env.CLAUDE_ENV_FILE).toBeUndefined();
});

it("does not accept a capability for another port or an arbitrary URL", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const token = "1".repeat(48);
  for (const endpoint of [
    `ws://127.0.0.1:45124/devtools/browser/${token}`,
    `ws://localhost:45123/devtools/browser/${token}`,
    `wss://example.invalid:45123/devtools/browser/${token}`,
    `ws://127.0.0.1:45123/devtools/browser/${token}?different=true`,
  ]) {
    await expect(prepareClaudeNativeWorkspace({...workspace,demo:{endpoint,port:45123,node:host.executable,
      playwright:"/bundled/playwright-core/index.js"}},account,runtime,host)).rejects.toThrow();
  }
});

it("protects sibling account data and known Desktop credential files without hiding cloned topics", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const data = path.join(account.home,"custom-desktop-data");
  const goga = path.join(account.home,".goga","desktop");
  const checkout = path.join(goga,"clones","sample-topic");
  await mkdir(checkout,{recursive:true});
  const workdir = {path:checkout, ...await lstat(checkout,{bigint:true})};
  const adapted = {...account,configDirectory:path.join(data,"assistant-claude-accounts","current")};
  const prepared = await prepareClaudeNativeWorkspace({...workspace,workdir},adapted,runtime,host,data);
  const protectedFiles = prepared.options.settings.sandbox.credentials.files;
  expect(protectedFiles).toEqual(expect.arrayContaining([
    {path:data, mode:"deny"},
    {path:path.join(goga,"assistant-chatgpt.json"),mode:"deny"},
    {path:path.join(goga,"assistant-connections.json"),mode:"deny"},
  ]));
  expect(protectedFiles).not.toEqual(expect.arrayContaining([
    {path:goga,mode:"deny"},
  ]));
});

it("stages the verified registry as a skills-only native Claude plugin, with no custom tool or project write", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const {options} = await prepareClaudeNativeWorkspace(workspace,account,runtime,host);
  const [plugin] = options.plugins;
  expect(plugin).toEqual({type:"local",path:path.join(runtime,"goga-desktop-skills")});
  expect(options.skills).toEqual(expect.arrayContaining([
    "goga-desktop:goga-pipeline-create",
    "goga-desktop:goga-pipeline-yaml",
    "goga-desktop:goga-workflow-yaml",
    "goga-desktop:goga-profile-yaml",
    "goga-desktop:goga-git-conflict-resolution",
  ]));
  expect(JSON.parse(await readFile(path.join(plugin.path,".claude-plugin","plugin.json"),"utf8"))).toMatchObject({name:"goga-desktop"});
  expect(await readFile(path.join(plugin.path,"skills","goga-pipeline-create","SKILL.md"),"utf8")).toContain("name: goga-pipeline-create");
  const id="goga-ui-processes";
  const source=await readFile(new URL("../resources/assistant/skills/"+id+"/SKILL.md",import.meta.url),"utf8");
  const staged=await readFile(path.join(plugin.path,"skills",id,"SKILL.md"),"utf8");
  expect(staged).toBe(source.replace(/^description: [^\r\n]+/m,"description: UI"));
  expect(options.settings.sandbox.filesystem?.denyWrite).toContain(plugin.path);
  await expect(lstat(path.join(plugin.path,".mcp.json"))).rejects.toThrow();
  await expect(lstat(path.join(workspace.workdir.path,".claude"))).rejects.toThrow();
});

it("makes the linked worktree's gitdir and shared metadata read-only in Plan", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const original = path.join(path.dirname(runtime),"original");
  const shared = path.join(original,".git");
  const gitdir = path.join(shared,"worktrees","topic");
  await mkdir(gitdir,{recursive:true});
  await writeFile(path.join(workspace.workdir.path,".git"),`gitdir: ${gitdir}\n`);
  await writeFile(path.join(gitdir,"commondir"),"../..\n");
  const { options } = await prepareClaudeNativeWorkspace({...workspace,plan:true},account,runtime,host);
  expect(options.settings.sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([gitdir,shared,workspace.workdir.path]));
});

it("uses one permission vote for each stock operation", async () => {
  const {account,host,workspace,runtime} = await fixture();
  const prepared = await prepareClaudeNativeWorkspace(workspace,account,runtime,host);
  expect(prepared.options.settings.permissions.ask).toEqual(expect.arrayContaining(["Bash","Read","Grep","Glob","Edit","Write","Skill"]));
  const {claudeNativeWorkspaceReview} = await import("../src/host/assistant/claude-native-acp-approval");
  const {claudeAcpToolNameKey}=await import("../src/host/assistant/private-stream");
  for (const [name,args] of Object.entries({Read:{file_path:workspace.workdir.path+"/README"},Grep:{pattern:"TODO"},
      Glob:{pattern:"*.md"},Skill:{skill:"goga-desktop:goga-pipeline-create"}})) {
    const card=claudeNativeWorkspaceReview("s",workspace.workdir.path,{
      sessionId:"s",toolCall:{toolCallId:"call",status:"pending",kind:"read",_meta:{[claudeAcpToolNameKey]:name},rawInput:args},
      options:[{name:"Approve",optionId:"once",kind:"allow_once"}],
    },false,[]);
    expect(card?.permission).toMatchObject({label:name.toLowerCase(),detail:JSON.stringify(args,null,2),mutates:false});
  }
});

it("keeps the sandbox on, requests host scope for just the reviewed native Bash, and never leaks its credentials", async () => {
  const {account,host,workspace,runtime} = await fixture();
  await build({entryPoints:["src/native/claude-stock-shell.ts"],outfile:host.runner,bundle:true,platform:"node",format:"cjs"});
  const authFile=path.join(account.configDirectory,"private");
  await writeFile(authFile,"synthetic-credential",{mode:0o600});
  const launch={...workspace,reviewedShell:true as const};
  const configured=await prepareClaudeNativeWorkspace(launch,account,runtime,host);
  const settings=configured.options.settings as any;
  expect(settings.sandbox.enabled).toBe(true);
  expect(settings.sandbox.autoAllowBashIfSandboxed).toBe(false);
  expect(settings.sandbox.allowUnsandboxedCommands).toBe(true);
  expect(settings.sandbox.network).toMatchObject({allowedDomains:[],strictAllowlist:false,allowLocalBinding:false});
  expect(settings.sandbox.network).not.toHaveProperty("allowUnixSockets");
  expect(settings.permissions.ask).toContain("Bash");
  const hooks=settings.hooks.PreToolUse;
  expect(hooks).toHaveLength(1);
  expect(hooks[0].matcher).toBe("Bash");
  expect(settings.hooks).not.toHaveProperty("PostToolUse");
  const input={tool_name:"Bash",tool_input:{command:"printf 'sample\\n'",description:"synthetic"}};
  const result=await exec("/bin/sh",["-c","printf %s \"$FIXTURE_INPUT\" | "+hooks[0].hooks[0].command],
    {env:{PATH:"/usr/bin:/bin",FIXTURE_INPUT:JSON.stringify(input)}});
  expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({
    permissionDecision:"ask",updatedInput:{...input.tool_input,dangerouslyDisableSandbox:true}});
  const cmd='test ! -r '+JSON.stringify(authFile)+' && test -z "$ANTHROPIC_API_KEY" && test -z "$CLAUDE_CONFIG_DIR" && echo public';
  const ran=await exec(configured.env.CLAUDE_CODE_SHELL_PREFIX,[cmd],{cwd:workspace.workdir.path,
    env:{...configured.env,HOME:account.home,ANTHROPIC_API_KEY:"synthetic-secret",CLAUDE_CONFIG_DIR:account.configDirectory}});
  expect(ran.stdout.trim()).toBe("public");
  // A process flag alone is not evidence of an active kernel restriction.
  const spoof=await exec(configured.env.CLAUDE_CODE_SHELL_PREFIX,[cmd],{cwd:workspace.workdir.path,
    env:{...configured.env,SANDBOX_RUNTIME:"1",HOME:account.home,ANTHROPIC_API_KEY:"synthetic-secret"}});
  expect(spoof.stdout.trim()).toBe("public");
});

it("projects every native workspace Bash request to one scope before the Desktop decision, without running it", async () => {
  const {account,host,workspace,runtime}=await fixture();
  await build({entryPoints:["src/native/claude-stock-shell.ts"],outfile:host.runner,bundle:true,platform:"node",format:"cjs"});
  const {options}=await prepareClaudeNativeWorkspace({...workspace,reviewedShell:true},account,runtime,host);
  const hook=options.settings.hooks!.PreToolUse[0].hooks[0].command;
  const probe=path.join(workspace.workdir.path,"must-not-run");
  const input={command:'printf invoked > '+JSON.stringify(probe)+'; make check',description:"check",timeout:3000};
  const review=(extra:Record<string,unknown>)=>exec("/bin/sh",["-c",'printf %s "$FIXTURE_INPUT" | '+hook],
    {env:{PATH:"/usr/bin:/bin",FIXTURE_INPUT:JSON.stringify({tool_name:"Bash",tool_input:{...input,...extra}})}});
  for(const fields of [{},{dangerouslyDisableSandbox:false},{dangerouslyDisableSandbox:true},
      {allowed_domains:[]},{allowed_domains:["example.invalid"]},{allowed_domains:["example.invalid"],dangerouslyDisableSandbox:true}]) {
    expect(JSON.parse((await review(fields)).stdout).hookSpecificOutput).toEqual({
      hookEventName:"PreToolUse",permissionDecision:"ask",updatedInput:{...input,dangerouslyDisableSandbox:true}});
  }
  for(const invalid of [{allowed_domains:null},{allowed_domains:"example.invalid"},{allowed_domains:[false]},
      {allowed_domains:[""]},{allowed_domains:["example.invalid\nother"]},{dangerouslyDisableSandbox:"false"}]) {
    await expect(review(invalid)).rejects.toMatchObject({code:2,stdout:""});
  }
  await expect(lstat(probe)).rejects.toMatchObject({code:"ENOENT"});
});

it("advertises vendor background Bash only while Desktop owns the job lifecycle", async()=>{
  const {account,host,workspace,runtime}=await fixture();
  const managed=await prepareClaudeNativeWorkspace({...workspace, background:true},account,runtime,host);
  expect(managed.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).not.toBe("1");
});

it("leaves Claude's own sibling cwd marker writable but protects the private task output subtree from an approved Bash",async()=>{
 const {account,host,workspace,runtime}=await fixture();
 await build({entryPoints:["src/native/claude-stock-shell.ts"],outfile:host.runner,bundle:true,platform:"node",format:"cjs"});
 const prepared=await prepareClaudeNativeWorkspace({...workspace,background:true,reviewedShell:true},account,runtime,host);
 const tmp=prepared.env.CLAUDE_CODE_TMPDIR;
 const capture=path.join(tmp,"claude-"+process.getuid!());
 await mkdir(capture,{recursive:true});
 const marker=path.join(tmp,"claude-dead-cwd"), protectedFile=path.join(capture,"must-not-write");
 const command='printf ok > '+JSON.stringify(marker)+' && ! (printf no > '+JSON.stringify(protectedFile)+') && printf success';
 const ran=await exec(prepared.env.CLAUDE_CODE_SHELL_PREFIX,[command],{cwd:workspace.workdir.path,env:prepared.env});
 expect(ran.stdout).toContain("success");
 expect(await readFile(marker,"utf8")).toBe("ok");
 await expect(readFile(protectedFile)).rejects.toMatchObject({code:"ENOENT"});
});

it("a selected user skill adds no plugin, executable tool or access to the source directory; Plan asks for the exact Read",async()=>{
  const {account,workspace,runtime,host}=await fixture();
  const directory=path.join(runtime,"readable-user-skills");
  const {options}=await prepareClaudeNativeWorkspace({...workspace,plan:true,skillReadDirectory:directory},account,runtime,host);
  expect(options.tools).toEqual(["Read","Glob","Grep","Bash","AskUserQuestion","Skill"]);
  expect(options.plugins).toHaveLength(1);
  expect(options.settings.permissions.ask).toContain(`Read(/${directory}/**)`);
  expect(options.settings.permissions.deny).toContain(`Write(/${directory}/**)`);
  expect(options.settings.sandbox.filesystem.denyWrite).toContain(directory);
  await expect(prepareClaudeNativeWorkspace({...workspace,skillReadDirectory:workspace.workdir.path},account,runtime,host)).rejects.toThrow();
});
