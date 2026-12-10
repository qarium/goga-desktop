// Required release-candidate check. This uses production composition loaded from
// the ASAR in a disposable environment. No app flags, account login, or private
// profile data are used. Both routes run real stock tools, with only remote
// model I/O replaced; this is not an OAuth or real Docker daemon test.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir, userInfo } from "node:os";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { isolatedEnvironment, assertDisposableRoot } from "./packaged-app-smoke.mjs";
import { runSmokeCommand } from "./smoke-command.mjs";

import {createServer as createHttpServer} from "node:http";
import {claudeRoutes,signedCandidateIdentity} from "./native-tool-contract-routes.mjs";
import {fixtureProcesses} from "./claude-fixture-processes.mjs";
import {localAccountModel} from "./claude-account-model-fixture.mjs";
import {nativeBackgroundFixture} from "./native-background-contract-fixture.mjs";
import {exerciseDiagramScreenshot} from "./claude-diagram-shot-fixture.mjs";
import {startClaudeDemo} from "./claude-demonstration-fixture.mjs";
import {exerciseToolFinalization} from "./claude-tool-finalization-fixture.mjs";
import {exerciseClaudeEmptyTurn} from "./claude-empty-turn-fixture.mjs";
import { reply,createClaudeTurn, initial, inspectionStage } from "./claude-custom-turn-fixture.mjs";

const desktopBroker = "goga_desktop";
const ownDiagnostics = "read_desktop_diagnostics";
const providerDiagnostics = "mcp__" + desktopBroker + "__" + ownDiagnostics;
const nativeWorkspace = ["AskUserQuestion", "Bash", "Edit", "Glob", "Grep", "Read", "Skill", "Write"];
const question = "Ordinary Claude contract fixture: read and find the marker in the root Dockerfile, then use Bash to edit it after approval.";
const customBase = "https://models.example.org/anthropic";
const fixtureAccount = "06f4c9ee-6572-4f95-8022-06c203507f93";
const safeName = (value) => typeof value === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(value);

function inspect(auth, record, requests, workspace, lastPhase) {
  const failures = [];
  if (!record) return { auth, failures: ["No acknowledged ACP session for this ordinary workspace route (" + lastPhase + ")"] };
  const native = record.nativeTools ?? [];
  const desktop = record.desktopTools;
  const mcpServers = record.mcpServers;
  const missing = nativeWorkspace.filter((name) => !native.includes(name));
  if (missing.length) failures.push("Native tools missing: " + missing.join(", "));
  if (record.cwd !== workspace) failures.push("ACP cwd is not the selected project repository");
  const legacy = desktop.filter((name) => name !== ownDiagnostics);
  if (legacy.length) failures.push("Desktop broker advertises: " + legacy.join(", "));
  if (mcpServers.length > 1 || mcpServers.some(name => name !== desktopBroker))
    failures.push("Unexpected ACP MCP registrations: " + mcpServers.join(", "));
  if (mcpServers.length && (desktop.length !== 1 || desktop[0] !== ownDiagnostics))
    failures.push("An ACP MCP server is registered without the diagnostics-only catalogue");
  if (!mcpServers.length && desktop.length)
    failures.push("Desktop tools declared without a registered ACP MCP server");
  {
    if (!requests.length) failures.push("No foreground Anthropic Messages tool declaration observed");
    for (const names of requests) {
      const missingAtProvider = (auth === "claude-custom" ? [...nativeWorkspace, "WebSearch", "WebFetch"] : nativeWorkspace).filter((name) => !names.includes(name));
      if (missingAtProvider.length)
        failures.push("Model input lacks native tools: " + missingAtProvider.join(", "));
      const foreign = names.filter(name => name.startsWith("mcp__") && name !== providerDiagnostics);
      if (foreign.length) failures.push("Model input contains disallowed MCP tools: " + foreign.join(", "));
      if (names.includes(providerDiagnostics) && !mcpServers.includes(desktopBroker))
        failures.push("Model input declares Desktop diagnostics without the registered Desktop broker");
    }
  }
  return { auth, native, desktop, mcpServers, provider: [...new Set(requests.flat())].sort(),
    workspaceCwd: record.cwd === workspace, failures: [...new Set(failures)] };
}

function bundlePaths(bundle) {
  const contents = path.join(bundle, "Contents");
  const resourcesPath = path.join(contents, "Resources");
  return {
    resourcesPath, appPath: path.join(resourcesPath, "app.asar"),
    executable: path.join(contents, "MacOS", "Goga Desktop"),
  };
}

// A controlled Unix listener, not an HTTP proxy or the user's Docker daemon.
// macOS sockaddr_un is short; the usual CI TEMPDIR can exceed its path budget.
export async function runClaudeToolContract(options) {
  const dir = await mkdtemp("/private/tmp/goga-claude-unix-");
  const socket = path.join(dir, "fixture.sock");
  const replies = [], dockerMarker="fixture-server-version-"+randomUUID();
  const server = createServer(peer => {
    const nonce="daemon-reply-"+randomUUID();
    replies.push(nonce);
    peer.on("error", () => {});
    peer.end(dockerMarker+"\n"+nonce+"\nname: Fixture agenda\ndescription: Synthetic pipeline\n\n---\n* " + inspectionStage + ":\n    title: Collect\n");
  });
  try {
    const started = once(server, "listening");
    server.listen(socket);
    await started;
    return await runContract(options, {socket,dockerMarker, count: () => replies.length,lastReply:()=>replies.at(-1)});
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, {recursive:true, force:true});
  }
}

function selectedRoutes({customOnly,backgroundAuth,route}){
  const selection=backgroundAuth ?? route ?? (customOnly?"claude-custom":"all");
  assert.ok(selection==="all"||claudeRoutes.includes(selection),"Unknown fixture connection");
  return selection==="all"?claudeRoutes:[selection];
}

async function runContract({ host, paths, root, runtimeFixture, customOnly = false, backgroundAuth,route }, daemon) {
  const owned = await lstat(root);
  assert.equal(await realpath(root), root);
  assert.match(path.basename(root), /^goga-claude-packaged-contract-[A-Za-z0-9]{6}$/);
  assert.ok(owned.isDirectory() && (owned.mode & 0o077) === 0 && owned.uid === process.getuid(),
    "Expected an owned private qualification root");
  const { HostService, DesktopStateStore, createDesktopAssistant, createPrivateClaudeInstaller } = host;
  for (const api of [HostService, DesktopStateStore, createDesktopAssistant, createPrivateClaudeInstaller])
    assert.equal(typeof api, "function", "Missing production acceptance export");
  const home = path.join(root, "app-home"), data = path.join(root, "app-data");
  const project = path.join(root, "project");
  const accountConfig = path.join(root, "account");
  for (const dir of [project, accountConfig]) await mkdir(dir, { mode: 0o700 });
  execFileSync("/usr/bin/git", ["init", "-q", "-b", "main", project], { stdio: "ignore" });
  await writeFile(path.join(project, "public.txt"), "Synthetic project only.\n", { flag: "wx" });
  await writeFile(path.join(project, "Dockerfile"), initial, { flag: "wx" });
  await writeFile(path.join(project, ".gitignore"), "/.fixture-*-invocations\n", {flag:"wx"});
  // GNU make itself records when the file is parsed, independently of recipe
  // entry, the child CLI, and the socket observed by the parent process.
  await writeFile(path.join(project,"Makefile"), [
    "record := $(shell /bin/pwd >> .fixture-make-invocations)",
    ".PHONY: check", "check:", "\t@/bin/pwd >> .fixture-recipe-invocations",
    "\t@GOGA_FIXTURE_FROM_MAKE=1 docker version", "",
  ].join("\n"), {flag:"wx"});
  await mkdir(path.join(project, ".goga", "pipelines"), {recursive:true});
  await writeFile(path.join(project, ".goga", "pipelines", "postmortems:agenda.yml"),
    "name: Test agenda\ndescription: Synthetic pipeline\n---\n- name: " + inspectionStage + "\n  title: Collect\n  prompt: |\n    Collect the test data.\n", {flag:"wx"});
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", project, ...args], { stdio: "ignore" });
  git("add", "--", "public.txt", "Dockerfile", "Makefile", ".gitignore", ".goga/pipelines/postmortems:agenda.yml");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null",
    "commit", "--no-gpg-sign", "-qm", "Synthetic input");
  const scope = "claude-production-contract";
  // Owned synthetic marker inside the assistant service data root; never open a real credential.
  const authCanary=path.join(data,"fixture-auth-canary.txt");
  await writeFile(authCanary,randomUUID(),{mode:0o600,flag:"wx"});
  await new DesktopStateStore(home, data).addProject({ id: scope, name: "Claude production contract", path: project });

  const privateRoot = path.join(data, "assistant-private-runtimes");
  const pin = JSON.parse(await readFile(new URL("../resources/assistant/distributions/private-claude-standalone.json", import.meta.url), "utf8"));
  const installer = createPrivateClaudeInstaller(privateRoot);
  try {
    if (runtimeFixture) {
      // Optional local optimization: copy ONLY the public pinned binaries.
      // The production installer verifies both immutable file pins after copy.
      const slot = path.join(privateRoot, pin.id);
      await mkdir(privateRoot, { mode: 0o700 });
      await mkdir(slot, { mode: 0o700 });
      for (const { name } of pin.files) {
        const target = path.join(slot, name);
        await copyFile(path.join(runtimeFixture, name), target);
        await chmod(target, 0o500);
      }
      assert.equal((await installer.status()).state, "installed", "Incorrect standalone fixture digest");
    } else {
      assert.equal(await installer.install(), "installed", "Could not install the pinned standalone Claude");
    }
  } finally {
    await installer.close();
  }
  const service = new HostService({ home, dataDir: data });
  async function openTopic(auth) {
    const record = await service.createTopicContext({ projectId: scope, year:"2026", branch:"normal-"+auth+"-topic", baseRef:"HEAD" });
    const {projectId, year, topic, branch, contextId, revision} = record;
    const ref = {projectId, year, topic, branch, contextId, revision};
    const {path:cwd} = await service.assistantWorkingDirectory(ref, await service.assistantOwner(ref));
    assert.notEqual(cwd,project);
    return {ref,cwd};
  }
  // Never execute Docker/Goga from the host. The fake CLI checks which Docker
  // would run and fails closed if the project's synthetic bin is not first.
  const fixtureBin = path.join(root, "project's bin");
  await mkdir(fixtureBin, { mode: 0o700 });
  const docker = path.join(fixtureBin, "docker"), goga = path.join(fixtureBin, "fixture-goga");
  await writeFile(docker, `#!/bin/sh
set -eu
if [ "$#" = 1 ] && [ "$1" = version ]; then
  if [ "\${GOGA_FIXTURE_FROM_MAKE:-}" = 1 ]; then
    pwd >> .fixture-make-docker-invocations
  else
    pwd >> .fixture-docker-invocations
  fi
  exec /usr/bin/nc -U "${daemon.socket}"
fi
[ "$#" = 3 ] && [ "$1" = pipeline ] && [ "$3" = --info ] || exit 92
case "$2" in
  postmortems:review) printf 'PROJECT_DOCKER_PATH_OK\\n' ;;
  postmortems:agenda) exec /usr/bin/perl -MSocket -e 'socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die "socket: $!"; connect($s, sockaddr_un($ARGV[0])) or die "connect: $!"; my @r=<$s>; if(-f ".fixture-goga-invocations"){ open(my $f, "<", ".fixture-goga-invocations") or die; my @n=<$f>; if(@n==2){print STDERR "fixture-pipeline-failed\\n"; exit 7;} } print @r' "${daemon.socket}" ;;
  *) exit 93 ;;
esac\n`, { mode: 0o500 });
  await writeFile(goga, `#!/bin/sh
set -eu
if [ "\${2:-}" = postmortems:agenda ]; then printf '%s\\n' "$PWD" >> .fixture-goga-invocations; fi
[ "$(command -v docker)" = "${docker}" ] || { echo "project Docker not found in PATH" >&2; exit 91; }
exec docker "$@"\n`, { mode: 0o500 });
  const backgroundSecret="bg-canary-"+randomUUID();
  const store = new DesktopStateStore(home, data), settings = await store.read(scope);
  await symlink("fixture-goga", path.join(fixtureBin, "goga"));
  await store.save(scope, { ...settings.value, executable: goga, env: [
    { key: "PATH", value: fixtureBin + ":/usr/bin:/bin", runtime: false, secret: false },
    ...(backgroundAuth?[{key:"FIXTURE_SECRET",value:backgroundSecret,runtime:false,secret:true}]:[]),
  ] }, settings.version);
  const routes=selectedRoutes({backgroundAuth,customOnly,route});
  const reports = [];
  let current, model;
  let modelRequests = 0;
  const respond = async packet => {
    modelRequests++;
    assert.ok(!JSON.stringify(packet).includes(backgroundSecret),"A synthetic project secret reached the model");
    // Claude may title or summarize this same prompt in a separate tools-free request.
    // A tools-free chat cannot pass: completion requires all native calls and their actual results.
    const foreground = Array.isArray(packet.tools) && packet.tools.length > 0 && Array.isArray(packet.messages) && packet.messages.some(message =>
      message.role === "user" && JSON.stringify(message.content).includes(question));
    if (foreground) {
      const names = (packet.tools ?? []).map(({name})=>name);
      assert.ok(names.every(safeName));
      current.responses.push(names);
    }
    if(current.jobs){
      const ids=packet.messages.filter(m=>m.role==="user").flatMap(m=>Array.isArray(m.content)?m.content:[])
        .filter(b=>b.type==="tool_result").map(b=>String(b.tool_use_id).replace(/^toolu_/,""));
      if(foreground){const results=packet.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==="tool_result");const last=results.at(-1);
        (current.jobTrace??=[]).push([ids,Boolean(packet.tools.find(t=>t.name==="Bash")?.input_schema?.properties?.run_in_background),last?.is_error,
          last?.is_error && String(last.content).includes("Tool use aborted")?"permission aborted":last?.is_error?"native error":undefined]);}
      const step=foreground?current.jobs.next(ids):undefined;
      return reply(packet,step?{id:"toolu_"+step.id,name:"Bash",input:{command:step.command,run_in_background:true,description:"Run bounded fixture"}}:undefined,
        current.jobs.follow?"Chat is free.":"Background fixture received.");
    }
    if(current.finalization) return current.finalization.respond(packet,foreground);
    return current.turn.respond(packet,foreground);
  };
  const originalFetch=globalThis.fetch;
  // Native Claude Local uses HTTP itself, not Node fetch. Only bind loopback;
  // normal API and Custom requests may use the same isolated provider response.
  const http=createHttpServer(async (req,res)=>{
    try {
      assert.equal(req.method,"POST");
      const chunks=[];let size=0;
      for await (const chunk of req){size+=chunk.length;assert.ok(size<8*1024*1024);chunks.push(chunk);}
      const response=await fromModel(new URL(req.url,localBase),{method:"POST",body:Buffer.concat(chunks).toString("utf8")});
      res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
    } catch {res.writeHead(400);res.end();}
  });
  const bound=once(http,"listening"); http.listen(0,"127.0.0.1"); await bound;
  const localBase="http://127.0.0.1:"+http.address().port;
  async function fromModel(url,options){
    const dest=new URL(url); assert.ok(["https://api.anthropic.com",new URL(customBase).origin,localBase].includes(dest.origin),"Unrecognized fixture model origin");
    assert.equal(options?.method,"POST");
    if(dest.pathname.endsWith("/count_tokens")) return Response.json({input_tokens:42});
    assert.ok(dest.pathname.endsWith("/v1/messages"),"Unexpected path "+dest.pathname);
    return respond(JSON.parse(String(options.body)));
  }
  globalThis.fetch=(url,options)=>{
    const dest=new URL(typeof url==="string" || url instanceof URL?url:url.url);
    if(dest.hostname==="127.0.0.1"||dest.hostname==="localhost") return originalFetch(url,options);
    return fromModel(dest,options);
  };
  const children=fixtureProcesses(root);
  try {
    const makeAssistant=(demo, routeState)=>createDesktopAssistant({
    ...paths, home, userData: data, packaged: true, privateRuntimeRoot: privateRoot, service,
    ...(demo && {demoAccess:async scope=>{
      assert.deepEqual(scope,routeState.selected,"Wrong workspace requested the demonstration");
      return demo.access();
    }}),
    crypto: { seal: value => Buffer.from(value).toString("base64"), open: value => Buffer.from(value, "base64").toString() },
    // Admit one empty disposable config directory at the ordinary authorization
    // boundary. Only our test process routes model traffic to loopback.
    nativeClaude: {
      has: async id => id === fixtureAccount,
      assertConnected: async id => {
        assert.equal(id, fixtureAccount);
        return { home, configDirectory: accountConfig, username: userInfo().username };
      },
    },
    observeClaudeSession: record => {
      assert.equal(record.auth,routeState.auth,"Wrong native Claude connection label");
      assert.ok(record.nativeTools?.every(safeName) ?? true);
      assert.ok(record.desktopTools.every(safeName));
      assert.ok(record.mcpServers.every(safeName));
      routeState.session = record;
      routeState.phase = "acknowledged session";
      if (record.auth === "claude-account") model.assertRouted(); // fail closed before session/prompt
    },
    customUpstream:fromModel, upstream:fromModel,
    });
    for (const auth of routes) {
      const {ref:selected,cwd} = await openTopic(auth);
      const start = daemon.count();
      const jobs=backgroundAuth?nativeBackgroundFixture(cwd,{secret:backgroundSecret}):undefined;
      current = {auth,selected,phase:"prepare route",responses:[],jobs};
      let assistant,demo,turn;
      try {
        // Each route runs in a different topic. A hung CDP client must fail
        // that route, not retain the show/lease or an ACP session of the next.
        if(!backgroundAuth) demo=await startClaudeDemo({root,...paths});
        assistant=await makeAssistant(demo,current);
        turn = current.turn = createClaudeTurn({cwd, project,authCanary,demo,dockerMarker:daemon.dockerMarker, connections:()=>daemon.count()-start,lastReply:daemon.lastReply});
        current.phase = "save connection";
        const scenarios=[...(auth==="claude-custom"?["provider401"]:[]),"inlineImageRejected","inlineImage","inlineImageAuto","autoWrite","reviewWrite","emptyAfterBashReject","diagramScreenshot"];
        if (auth === "claude-account") model = await localAccountModel({root,home,config:accountConfig,entry:path.join(privateRoot,pin.id,"claude-agent-acp"),respond,expectedSessions:jobs?3:2+scenarios.length});
        const connectionTemplate=auth === "claude-account"
          ? { name: "Account fixture", agent: "claude", auth, claudeNativeAccountId: fixtureAccount, endpoint: "", model: "" }
          : auth==="claude-custom"?{name:"Custom fixture",agent:"claude",auth,endpoint:customBase,model:"glm-5.4"}:
          {name:auth+" fixture",agent:"claude",endpoint:auth==="claude-api"?"https://api.anthropic.com/v1":localBase+"/v1",
            model:"claude-fixture",env:{ANTHROPIC_API_KEY:"fixture-"+randomUUID()}};
        const connection = await assistant.saveConnection(connectionTemplate);
        current.phase = "open topic chat";
        const chat = await assistant.open(selected, connection.id);
        current.phase = "start workspace turn";
        const prompt = {question, intent:"screen.help", attachments:[]};
        if(jobs){
          let requestsAtShutdown;
          await jobs.run({api:assistant,chat,debug:()=>current.jobTrace??[],send:(c,f)=>assistant.send(c.handle,c.generation,{...prompt,question:f?question+" Reply while jobs run.":question},randomUUID()),
            reopen:()=>assistant.open(selected,connection.id),shutdown:async()=>{requestsAtShutdown=modelRequests;await assistant.shutdownBackgroundTasks();assistant.dispose();}});
          assert.ok(await children.drain()>0,"No real ACP child was observed");
          jobs.report.lateModelRequests=modelRequests-requestsAtShutdown;
          assert.equal(jobs.report.lateModelRequests,0,"Real model invocation during or after native shutdown");
        }else{
          await turn.exercise(assistant, chat, randomUUID(), prompt);
          await turn.saved(await assistant.open(selected,connection.id));
          {
            turn.report.finalization=[];
            const failures=[];
            for(const scenario of scenarios){
              const separate=await assistant.saveConnection({...connectionTemplate,name:"Finalization fixture "+auth+" "+scenario});
              const open=()=>assistant.open(selected,separate.id);
              const record={scenario}; turn.report.finalization.push(record);
              const exercise=scenario==="diagramScreenshot"?exerciseDiagramScreenshot:scenario==="emptyAfterBashReject"?exerciseClaudeEmptyTurn:exerciseToolFinalization;
              try {await exercise({assistant,open,cwd,imageTemp:root,demo,question,scenario,record,install:fixture=>{current.finalization=fixture;}});}
              catch(err){failures.push(scenario+": "+String(err?.message??err));}
            }
            assert.equal(failures.length,0,failures.join("; "));
          }
        }
      } catch (err) {
        current.error=String(err?.message ?? err).slice(0,800);
      } finally {
        try { assistant?.dispose(); }
        finally {
          try { await demo?.close(); }
          finally {
            try { await children.drain(); }
            finally { if(model) {await model.close();model=undefined;} }
          }
        }
      }
      const report = inspect(auth,current.session,current.responses,cwd,current.phase);
      if(jobs)report.background=jobs.report;else report.turn=turn?.report;
      report.modelFixture = auth === "claude-account" ? "loopback Messages at Account process launch; no OAuth" : "disposable Custom upstream";
      if (current.error) report.failures.push(current.error);
      reports.push(report);
    }
  } finally {
    try { await service.dispose(); } finally {
      children.close();
      globalThis.fetch=originalFetch; http.closeAllConnections(); await new Promise(r=>http.close(r));
    }
  }
  return reports;
}

async function main() {
  assert.equal(process.platform, "darwin", "Native macOS required");
  assert.equal(process.arch, "arm64", "Apple Silicon required");
  const args = process.argv.slice(2);
  const route=args.at(-1)?.startsWith("--route=")?args.pop().slice("--route=".length):undefined;
  if(route!==undefined)assert.ok(claudeRoutes.includes(route),"Unknown fixture connection");
  const backgroundAuth=args.at(-1)?.startsWith("--background=")?args.pop().slice("--background=".length):undefined;
  if(backgroundAuth)assert.ok(backgroundAuth==="all"||claudeRoutes.includes(backgroundAuth));
  const customOnly = args.at(-1) === "--custom-only";
  if (customOnly) args.pop();
  if(route)assert.ok(!backgroundAuth&&!customOnly,"Select a single fixture mode");
  const [bundleArg, fixtureArg, ...unexpected] = args;
  if (bundleArg === "--inside") {
    const [root, bundle, runtimeFixture] = unexpected;
    assert.ok(root && bundle && unexpected.length <= 3);
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
    const paths = bundlePaths(bundle);
    assert.equal(await realpath(process.execPath), paths.executable, "Packaged app executable required");
    assert.equal(process.env.HOME, path.join(root, "app-home"));
    assert.equal(process.env.TMPDIR, path.join(root, "app-tmp"));
    assert.equal(process.env.GOGA_DESKTOP_DATA_DIR, path.join(root, "app-data"));
    const require = createRequire(import.meta.url);
    const reports = await runClaudeToolContract({
      host: require(path.join(paths.appPath, "dist-electron", "claude-contract-host.cjs")), paths, root, runtimeFixture, customOnly, backgroundAuth,route,
    });
    console.log(JSON.stringify(reports));
    return;
  }
  if (!bundleArg || unexpected.length) throw Error("Usage: node scripts/smoke-claude-contract.mjs '/path/Goga Desktop.app' [pinned public runtime fixture] [--custom-only]");
  const bundle = await realpath(bundleArg);
  assert.ok(bundle.endsWith(".app"));
  const signedCandidate=signedCandidateIdentity(bundle);
  const { executable, appPath } = bundlePaths(bundle);
  assert.ok((await lstat(executable)).isFile() && (await lstat(appPath)).isFile(), "Real Goga bundle required");
  const runtimeFixture = fixtureArg ? await realpath(fixtureArg) : undefined;
  const tmp = await realpath(tmpdir());
  if (runtimeFixture)
    assert.ok(runtimeFixture.startsWith(tmp + path.sep) || runtimeFixture.startsWith("/private/tmp/"),
      "A public runtime fixture must be in a temporary directory");
  const root = await mkdtemp(path.join(tmp, "goga-claude-packaged-contract-"));
  try {
    await assertDisposableRoot(root);
    for (const dir of ["app-home", "app-data", "app-tmp"]) await mkdir(path.join(root, dir), { mode: 0o700 });
    const result = await runSmokeCommand(executable,
      [fileURLToPath(import.meta.url), "--inside", "--", root, bundle, ...(runtimeFixture ? [runtimeFixture] : []), ...(customOnly ? ["--custom-only"] : []),...(backgroundAuth?["--background="+backgroundAuth]:[]),...(route?["--route="+route]:[])], {
        cwd: root, env: { ...isolatedEnvironment(root), ELECTRON_RUN_AS_NODE: "1" },
        timeout: runtimeFixture ? 600_000 : 750_000, maxBuffer: 64_000,
      });
    const reports = JSON.parse(result.stdout).map(r=>({...r,signedCandidate}));
    assert.deepEqual(reports.map(report => report.auth), selectedRoutes({backgroundAuth,customOnly,route}),
      "Both ordinary routes must have observed results");
    process.stdout.write(JSON.stringify(reports, null, 2) + "\n");
    const failed = reports.filter(({ failures }) => failures.length);
    if (failed.length) {
      for (const r of failed) console.error(r.auth + " packaged contract: " + r.failures.join("; "));
      process.exitCode = 1;
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
