import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import enErrors from "../locales/en/assistantErrors.json";
import standaloneClaude from "../resources/assistant/distributions/private-claude-standalone.json";
import { createClaudeWorkspaceBashRunner } from "../src/host/assistant/claude-workspace-bash";
import { createDeferredActionExecutor } from "../src/host/assistant/deferred-actions";
import { AssistantDomain } from "../src/host/assistant/domain";
import * as modelGateway from "../src/host/assistant/model-gateway";
import * as claudeWebFetch from "../src/host/assistant/claude-native-web-fetch";
import * as toolServer from "../src/host/assistant/tool-server";
import { assistantExecutor } from "../src/host/assistant/tools";
import { ManagedACP } from "../src/host/assistant/transport";
import { createFocusedDesktopDiagnosticReader, DesktopDiagnosticsJournal, desktopDiagnosticOwner } from "../src/host/desktop-diagnostics";
import { DesktopStateStore } from "../src/host/desktop-state";
import { CommandExitError, type Runner } from "../src/host/process";
import { HostService } from "../src/host/service";
import { withAssistantModel } from "./helpers/assistant-model-fixture";

const dist = process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE;
const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
const endpoint = "https://models.example.org/anthropic";
const claim = "AST parsing failed with 7 error(s)";
const diagnosticSecret = "xoxb-qualification-only-synthetic-diagnostic-token";
const proof = "description: [fixture remains unchanged";
const command = "/usr/bin/nl -ba CODEMANIFEST";
const controlQuestion = "Ordinary control question for the same Claude project.";
const bashTool = "mcp__goga_desktop__bash";
const questionTool = "mcp__goga_desktop__ask_desktop_user";
const changeTool = "mcp__goga_desktop__propose_action";
const previousBadge = { kind: "fragment", title: "Existing badge", text: "Existing attached workspace excerpt" };
const question = {
  mode:"binary", prompt:"Review this proposed repair?",
  context:"Cause: line 1 contains an unclosed sequence.\nChanges: close the sequence in CODEMANIFEST.\nVerification: parse this manifest independently.",
  options:[], allowCustom:true,
};

async function inspectNativeProfile(directory: string, masked: readonly string[], question = controlQuestion): Promise<boolean> {
  let savedTurn = false;
  for (const item of await readdir(directory, {withFileTypes:true})) {
    const name = path.join(directory, item.name);
    if (item.isDirectory()) {
      savedTurn = await inspectNativeProfile(name, masked, question) || savedTurn;
    } else if (item.isFile()) {
      const data = await readFile(name);
      for (const secret of masked) expect(data.includes(secret), "A relay credential entered the native Claude profile").toBe(false);
      savedTurn ||= item.name.endsWith(".jsonl") && data.includes(question);
    }
  }
  return savedTurn;
}

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" || !dist ||
    process.platform !== "darwin" || process.arch !== "arm64")(
  "real Claude Custom uses its ordinary native session and attachments for a selected Desktop failure without rerunning it",
  async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()),"goga-claude-custom-broker-test-"));
    const privateRoot = path.join(root,"runtimes");
    const slot = path.join(privateRoot,standaloneClaude.id);
    const project = path.join(root,"project"), home = path.join(root,"home"), data = path.join(root,"data");
    const source = path.join(project,"CODEMANIFEST");
    const scope = "custom-broker-fixture-project", original = proof+"\n";
    const providerSecret = "synthetic-claude-custom-broker-test-token";
    const journal = new DesktopDiagnosticsJournal();
    const originalRun = vi.fn<Runner["command"]>(async (_exe,args,cwd) => {
      expect(args).toEqual(["schema"]);
      expect(cwd).toBe(project);
      throw new CommandExitError("fixture goga schema exited",1,"private stdout",claim+"\n"+diagnosticSecret+"\n");
    });
    const service = new HostService({
      home, dataDir:data, diagnostics:journal,
      runner:{command:originalRun, start:vi.fn(), kill:vi.fn()},
    });
    try {
      await mkdir(home,{mode:0o700});
      await mkdir(project,{mode:0o700});
      await writeFile(source,original);
      await mkdir(privateRoot,{mode:0o700});
      await mkdir(slot,{mode:0o700});
      for (const {name} of standaloneClaude.files) {
        const target = path.join(slot,name);
        await copyFile(path.join(dist!,name),target,constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        await chmod(target,0o500);
      }
      const store = new DesktopStateStore(home,data);
      await store.addProject({id:scope,name:"Custom diagnostic fixture",path:project});
      const failure = await service.readOverviewSchema(scope).then(() => null,error => error);
      const selected = await service.recordDesktopFailure(scope,"readOverviewSchema",failure);
      expect(selected).toBeTruthy();
      const owner = desktopDiagnosticOwner(scope,await service.assistantOwner(scope))!;
      journal.finish(journal.begin({owner, operationKey:"desktop.request", origin:"background"}),{
        phase:"execute",outcome:"failed",errorCode:"operation-failed",
        invocation:{kind:"request",method:"readOverviewFile",target:"unselected-attempt.md"},
        observedFailure:{code:"not-found"},
      });

      const commands = createClaudeWorkspaceBashRunner(() => home);
      const approvedShell = vi.fn<typeof commands>(async (wd,shell,script,signal,readOnly) => {
        expect(wd.path).toBe(project);
        expect(script).toBe(command);
        expect(readOnly).not.toBe(true);
        expect(JSON.stringify(shell)).not.toContain(providerSecret);
        return commands(wd,shell,script,signal,readOnly);
      });
      await withAssistantModel([], async (ordinaryPort) => withAssistantModel([
        {name:"bash",args:()=>({command})},
        {name:"ask_desktop_user",args:()=>question},
      ],async (diagnosticPort) => withAssistantModel([], async (continuationPort) => {
        let port = ordinaryPort;
        const sessionsRoot = path.join(root, "claude-sessions");
        const relayTokens: string[] = [];
        const actualGateway = modelGateway.customClaudeModelGateway;
        const watchGateway = vi.spyOn(modelGateway, "customClaudeModelGateway").mockImplementation(async (...args) => {
          const relay = await actualGateway(...args);
          relayTokens.push(relay.token);
          return relay;
        });
        const createActualToolServer = toolServer.createToolServer;
        const brokerEvents: {names:string[]; listed:boolean}[] = [];
        const watchBroker = vi.spyOn(toolServer,"createToolServer").mockImplementation(async (...args) => {
          const event = {names:args[0].list.map(tool=>tool.name),listed:false};
          brokerEvents.push(event);
          const actual = await createActualToolServer(...args);
          void actual.waitForCatalog().then(()=>{event.listed=true;});
          return actual;
        });
        const modelRequests: {
          raw:string; names:string[]; focused:boolean; foreground:boolean; catalogueListed:boolean;
          expectedSystemTitle:boolean; stream:boolean; budget?:number; roles:string[];
        }[] = [];
        const upstream: typeof fetch = async (url,init) => {
          if (url === endpoint+"/v1/messages/count_tokens") {
            expect(String(init?.body)).not.toContain(claim);
            return Response.json({input_tokens:15});
          }
          expect(url).toBe(endpoint+"/v1/messages");
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer "+providerSecret);
          const raw = String(init?.body);
          const body = JSON.parse(raw);
          const system = JSON.stringify(body.system ?? null);
          const roles = Array.isArray(body.messages) ? body.messages.map((m:{role:string})=>m.role) : [];
          const observation = {names:(body.tools ?? []).map((tool:{name:string})=>tool.name),
            focused:raw.includes(claim), catalogueListed:brokerEvents.at(-1)?.listed ?? false,
            foreground:roles.includes("system") || system.includes("Available tools for this turn:"),
            expectedSystemTitle:/\b(?:session|conversation|chat) title\b|generate (?:a|the).{0,32}\btitle\b/i.test(system),
            stream:body.stream === true,
            ...(typeof body.max_tokens === "number" && {budget:body.max_tokens}),
            roles,
          };
          modelRequests.push({raw,...observation});
          if (process.env.GOGA_ASSISTANT_TEST_CATALOGUE_TRACE === "1")
            process.stderr.write("Synthetic Claude Messages: " + JSON.stringify(observation) + "\n");
          // Only this synthetic loopback endpoint gets the Messages payload.
          return fetch("http://127.0.0.1:"+port+"/messages",{...init,headers:{"Content-Type":"application/json"}});
        };
        const runtime = new ManagedACP(
          app ? path.join(app,"Contents/Resources/assistant-runtimes/qwen") : path.resolve("node_modules/@qwen-code/qwen-code"),
          app ? path.join(app,"Contents/MacOS/Goga Desktop") : path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
          privateRoot,undefined,false,undefined,undefined,upstream,undefined,undefined,sessionsRoot,
        );
        const ask = vi.spyOn(runtime, "ask");
        const domain = new AssistantDomain(home,
          {seal:plain=>Buffer.from(plain).toString("base64"),open:sealed=>Buffer.from(sealed,"base64").toString()},
          scopeRef=>service.assistantOwner(scopeRef),runtime,assistantExecutor(service),undefined,undefined,undefined,
          (scopeRef,key)=>service.assistantWorkingDirectory(scopeRef,key),undefined,
          createDeferredActionExecutor(service,approvedShell),createFocusedDesktopDiagnosticReader(journal));
        try {
          const saved = await domain.saveConnection({name:"GLM-5.4 fixture",agent:"claude",auth:"claude-custom",
            claudeCustomAuth:"bearer",endpoint,model:"glm-5.4",env:{ANTHROPIC_API_KEY:providerSecret}});
          const chat = await domain.open(scope,saved.id);
          const ordinary = await domain.send(chat.handle,chat.generation,{
            question:controlQuestion, intent:"screen.help", attachments:[],
          },randomUUID());
          expect(ordinary.messages.at(-1)?.text).toBe("synthetic desktop reply");
          const firstOrdinary = modelRequests.find(row=>!row.focused && row.foreground && row.raw.includes(controlQuestion));
          expect(firstOrdinary?.raw).not.toContain(claim);
          port = diagnosticPort;
          const pending = domain.send(chat.handle,chat.generation,{
            question:enErrors.diagnosePrompt, intent:"screen.help", attachments:[previousBadge],
            diagnosticRef:selected!,
          },randomUUID());
          void pending.catch(()=>{});
          const poll = vi.waitFor(async () => {
            const row = (await domain.permissions(chat.handle,chat.generation)).find(p=>p.label==="bash");
            if (!row) throw Error("No Bash approval yet");
            return row;
          },{timeout:20000});
          const approval = await Promise.race([poll,pending.then(() => null)]);
          const firstDiagnostic = modelRequests.find(row=>row.focused && row.foreground);
          const facts = JSON.stringify({brokerEvents, modelRequests:modelRequests.map(({raw:_raw,...fact})=>fact)});
          expect(firstOrdinary, facts).toBeDefined();
          expect(firstDiagnostic?.names.slice().sort(), facts).toEqual(firstOrdinary?.names.slice().sort());
          expect(firstOrdinary?.names, facts).toEqual(expect.arrayContaining([bashTool, questionTool, changeTool]));
          expect(firstOrdinary?.names).not.toContain("mcp__goga_desktop__read_conversation_message");
          expect(firstOrdinary?.names).not.toContain("mcp__goga_desktop__read_desktop_diagnostics");
          expect(firstDiagnostic?.raw).toContain(claim);
          expect(firstDiagnostic?.raw).toContain(controlQuestion);
          expect(firstDiagnostic?.raw).not.toContain(selected);
          const firstSession = ask.mock.calls[0][1].claudeSession;
          const reusedSession = ask.mock.calls[1][1].claudeSession;
          expect(reusedSession?.binding).toEqual(firstSession?.binding);
          expect(reusedSession?.previous).toMatchObject({sessionId: expect.any(String)});
          const selectedPacket = JSON.parse(firstDiagnostic!.raw).messages
            .flatMap((message:{content?:unknown})=> Array.isArray(message.content) ? message.content : [message.content])
            .flatMap((content:unknown)=> {
              const plain = typeof content === "string" ? content :
                content && typeof content === "object" && "text" in content ? content.text : undefined;
              if (typeof plain !== "string") return [];
              try { return [JSON.parse(plain)]; } catch { return []; }
            })
            .find((packet:{question?:unknown})=>packet?.question === enErrors.diagnosePrompt);
          expect(selectedPacket).toMatchObject({
            language:"en",intent:"screen.help",
            attachments:[previousBadge,expect.objectContaining({kind:"desktop-error"})],
          });
          expect(selectedPacket).not.toHaveProperty("conversation");
          expect(JSON.parse(selectedPacket.attachments[1].text)).toMatchObject({
            invocation:{kind:"request",method:"readOverviewSchema",command:{kind:"command",program:"goga",args:["schema"]}},
            observedFailure:{code:"command-exit",exitCode:1,stderr:{text:expect.stringContaining("[redacted]")}},
          });
          if (!approval) throw Error("The live custom turn completed without Bash approval");
          expect(approval).toMatchObject({mutates:true,bashPreview:"command",detail:expect.stringContaining(command)});
          expect(approval.automatic).toBeUndefined();
          expect(approvedShell).not.toHaveBeenCalled();
          await domain.decide(chat.handle,chat.generation,approval.id,true);
          const parked = await pending;
          expect(parked.interaction).toMatchObject({kind:"question",status:"waiting",
            question:{mode:"binary",prompt:question.prompt,context:question.context}});
          const execution = parked.messages.at(-1)?.toolActivity?.find(entry=>entry.name==="bash");
          expect(execution?.state).toBe("completed");
          expect(JSON.parse(execution?.receipt ?? "null")).toMatchObject({
            operation:"bash", command, workingDirectory:project, exitCode:0, stdout:expect.stringContaining(proof+"\n"), stderr:"",
          });
          expect(approvedShell).toHaveBeenCalledOnce();
          const followUpWithEvidence = modelRequests.find(row=>row.focused && row.foreground && row.raw.includes(proof));
          expect(followUpWithEvidence?.raw).toContain(proof);
          const askRoundCount = modelRequests.length;
          const questionId = parked.interaction!.id;
          await domain.resolveInteraction(chat.handle,chat.generation,questionId,{
            kind:"question",answer:{action:"accept",optionIds:["yes"]},
          });
          port = continuationPort;
          const done = await domain.continueInteraction(chat.handle,chat.generation,questionId,randomUUID(),{operationMode:"review"});
          expect(done.messages.at(-1)?.text).toBe("**Plan agreed.** Files unchanged.");
          const continuation = modelRequests.slice(askRoundCount).filter(row=>row.foreground);
          expect(continuation.length).toBeGreaterThan(0);
          expect(continuation.some(row=>row.names.includes(bashTool) && row.names.includes(changeTool))).toBe(true);
          expect(continuation[0]?.raw).toContain(claim);
          expect(continuation[0]?.raw).toContain(controlQuestion);
          expect(continuation[0]?.raw).toContain(previousBadge.text);
          expect(approvedShell).toHaveBeenCalledOnce();
          // A stock title/prelude request is neither the diagnostic turn nor
          // an authorization to send the record a second time without its scope.
          const focusedRequests = modelRequests.filter(row=>row.focused);
          expect(focusedRequests.length).toBeGreaterThan(0);
          expect(focusedRequests.every(row=>row.foreground && row.catalogueListed)).toBe(true);
          const all = modelRequests.map(row=>row.raw).join("\n");
          expect(all).toContain(claim);
          expect(all).toContain(proof);
          expect(all).not.toContain("unselected-attempt");
          expect(all).not.toContain(providerSecret);
          expect(all).not.toContain(diagnosticSecret);
          expect(all).not.toContain("private stdout");
          expect(new Set(relayTokens).size).toBe(3);
          expect(await inspectNativeProfile(sessionsRoot, [providerSecret, diagnosticSecret, ...relayTokens])).toBe(true);
          expect(originalRun).toHaveBeenCalledOnce();
          expect(await readFile(source,"utf8")).toBe(original);
          expect(await readdir(project)).toEqual(["CODEMANIFEST"]);
        } finally {
          domain.dispose();
          watchBroker.mockRestore();
          watchGateway.mockRestore();
        }
      }, undefined, undefined, '{"answer":"**Plan agreed.** Files unchanged."}')));
    } finally {
      await service.dispose();
      await rm(root,{recursive:true,force:true});
    }
  },
  90000,
);

const priorWebTurn = "Remember cedar-4837 for this ordinary chat.";
const webBadge = { kind:"fragment" as const, title:"Existing context", text:"Only the foreground should see cedar-badge-9711." };
const stockQuery = "IANA example domains reference fixture";
const stockQueryDenied = stockQuery + " rejected";
const stockURL = "https://example.org/qa/";
const stockFetchPrompt = "Return the first heading from this page.";
const stockResult = "Exact approved page fixture 8431";

type FixtureMessages = {
  model: string;
  stream?: boolean;
  tools?: {name:string; type?:string}[];
  messages?: {role:string; content?:string | Array<Record<string,unknown>>}[];
};

function stockMessagesReply(body: FixtureMessages, id: number, blocks: Record<string,unknown>[]) {
  const stop = blocks[0]?.type === "tool_use" ? "tool_use" : "end_turn";
  const message = {id:"msg_web_fixture_"+id,type:"message",role:"assistant",model:body.model,
    content:blocks,stop_reason:stop,stop_sequence:null,usage:{input_tokens:31,output_tokens:17}};
  if (!body.stream) return Response.json(message);
  const frames: Record<string,unknown>[] = [{type:"message_start",message:{...message,content:[],stop_reason:null}}];
  for (const [index,block] of blocks.entries()) {
    const input = block.type === "tool_use" || block.type === "server_tool_use";
    const text = block.type === "text";
    frames.push({type:"content_block_start",index,content_block:
      text ? {...block,text:""} : input ? {...block,input:{}} : block});
    if (text || input) frames.push({type:"content_block_delta",index,delta:
      text ? {type:"text_delta",text:block.text} : {type:"input_json_delta",partial_json:JSON.stringify(block.input)}});
    frames.push({type:"content_block_stop",index});
  }
  frames.push({type:"message_delta",delta:{stop_reason:stop,stop_sequence:null},usage:{output_tokens:17}},
    {type:"message_stop"});
  return new Response(frames.map(frame=>"event: "+frame.type+"\ndata: "+JSON.stringify(frame)+"\n\n").join(""),
    {headers:{"content-type":"text/event-stream"}});
}

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" || !dist ||
    process.platform !== "darwin" || process.arch !== "arm64")(
  "keeps native WebSearch and WebFetch in the ordinary Claude Custom chat, with one manual review under Auto",
  async () => {
    const fixture = await mkdtemp(path.join(await realpath(tmpdir()),"goga-claude-custom-web-test-"));
    const privateRoot = path.join(fixture,"runtimes");
    const slot = path.join(privateRoot,standaloneClaude.id);
    const project = path.join(fixture,"project"), home = path.join(fixture,"home"), data = path.join(fixture,"data");
    const sessions = path.join(fixture,"sessions"), scope = "ordinary-claude-web-fixture";
    const providerSecret = "synthetic-native-web-only-provider-secret";
    const runner: Runner = {command:vi.fn(async()=>{throw Error("Unexpected command");}), start:vi.fn(),kill:vi.fn()};
    const service = new HostService({home,dataDir:data,runner});
    const checks = vi.fn(async (_hostname: string) => true);
    const reads = vi.fn(async (_url: string) => ({body:Buffer.from("<h1>"+stockResult+"</h1>"),contentType:"text/html; charset=utf-8"}));
    const savedTokens: string[] = [];
    const mcpCatalogues: string[][] = [];
    const actualEgress = claudeWebFetch.createClaudeNativeWebFetchEgress;
    const actualToolServer = toolServer.createToolServer;
    const actualGateway = modelGateway.customClaudeModelGateway;
    const bridge = vi.spyOn(claudeWebFetch,"createClaudeNativeWebFetchEgress").mockImplementation(args =>
      actualEgress({...args,checkDomain:checks,readPage:reads}));
    const gate = vi.spyOn(modelGateway,"customClaudeModelGateway").mockImplementation(async (...args) => {
      const relay = await actualGateway(...args);
      savedTokens.push(relay.token);
      return relay;
    });
    const mcp = vi.spyOn(toolServer,"createToolServer").mockImplementation((args, signal) => {
      mcpCatalogues.push(args.list.map(tool=>tool.name));
      return actualToolServer(args,signal);
    });
    type Kind = "ordinary"|"search"|"fetch"|"reject"|"after restart";
    type Request = {kind:Kind; mode:"foreground"|"hosted"|"page"|"utility"; raw:string; body:FixtureMessages};
    const requests: Request[] = [];
    let turn: Kind = "ordinary";
    let sequence=0;
    const nativeTool = (id:string,name:string,input:object) => ({type:"tool_use",id,name,input});
    const answer = (text:string) => ({type:"text",text:JSON.stringify({answer:text})});
    const nativeSearchId = "toolu_fixture_stock_search";
    const nativeFetchId = "toolu_fixture_stock_fetch";
    const nativeRejectId = "toolu_fixture_stock_reject";
    const upstream: typeof fetch = async (url,init) => {
      if (url === endpoint+"/v1/messages/count_tokens") return Response.json({input_tokens:31});
      expect(url).toBe(endpoint+"/v1/messages");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer "+providerSecret);
      const raw = String(init?.body);
      for (const secret of [providerSecret,...savedTokens]) expect(raw).not.toContain(secret);
      const body: FixtureMessages = JSON.parse(raw);
      const names=body.tools?.map(tool=>tool.name) ?? [];
      const mode = body.tools?.some(tool=>tool.type==="web_search_20250305") ? "hosted" :
        names.includes("WebSearch") || names.includes("WebFetch") ? "foreground" :
        raw.includes(stockResult) ? "page" : "utility";
      requests.push({kind:turn,mode,raw,body});
      const respond = (...blocks: Record<string,unknown>[]) => stockMessagesReply(body,++sequence,blocks);
      if (mode==="hosted") return respond(
        {type:"server_tool_use",id:"srvtoolu_stock",name:"web_search",caller:{type:"direct"},input:{query:stockQuery}},
        {type:"web_search_tool_result",tool_use_id:"srvtoolu_stock",caller:{type:"direct"},
          content:[{type:"web_search_result",title:"Synthetic QA result",url:stockURL,
            encrypted_content:"public-only-fixture",page_age:null}]},
        {type:"text",text:"Synthetic QA result: "+stockURL},
      );
      if (mode==="page") return respond({type:"text",text:stockResult});
      if (mode==="utility" && !names.length) return respond({type:"text",text:'{"title":"Stock web test"}'});
      const results = (body.messages ?? []).flatMap(message=>typeof message.content === "string" ? [] : message.content ?? []);
      const got = (id:string) => results.some(block=>block.type==="tool_result" && block.tool_use_id===id);
      if (turn==="search" && names.includes("WebSearch") && !got(nativeSearchId))
        return respond(nativeTool(nativeSearchId,"WebSearch",{query:stockQuery}));
      if (turn==="fetch" && names.includes("WebFetch") && !got(nativeFetchId))
        return respond(nativeTool(nativeFetchId,"WebFetch",{url:stockURL,prompt:stockFetchPrompt}));
      if (turn==="reject" && names.includes("WebSearch") && !got(nativeRejectId))
        return respond(nativeTool(nativeRejectId,"WebSearch",{query:stockQueryDenied}));
      return respond(answer("Ordinary native turn: "+turn));
    };
    let domain: AssistantDomain | undefined;
    try {
      for (const directory of [home,project,slot]) await mkdir(directory,{recursive:true,mode:0o700});
      for (const {name} of standaloneClaude.files) {
        await copyFile(path.join(dist!,name),path.join(slot,name),constants.COPYFILE_EXCL|constants.COPYFILE_FICLONE);
        await chmod(path.join(slot,name),0o500);
      }
      await new DesktopStateStore(home,data).addProject({id:scope,name:"Disposable fixture",path:project});
      const runtime = new ManagedACP(
        app ? path.join(app,"Contents/Resources/assistant-runtimes/qwen") : path.resolve("node_modules/@qwen-code/qwen-code"),
        app ? path.join(app,"Contents/MacOS/Goga Desktop") : path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
        privateRoot,undefined,false,undefined,undefined,upstream,undefined,undefined,sessions,
      );
      const ask = vi.spyOn(runtime,"ask");
      const makeDomain = () => new AssistantDomain(home,
        {seal:s=>Buffer.from(s).toString("base64"),open:s=>Buffer.from(s,"base64").toString()},(s)=>service.assistantOwner(s),
        runtime,assistantExecutor(service),undefined,undefined,undefined,
        (s,owner)=>service.assistantWorkingDirectory(s,owner),undefined,createDeferredActionExecutor(service));
      const send = (current:AssistantDomain, chat:Awaited<ReturnType<AssistantDomain["open"]>>, question:string,
        attachments: [typeof webBadge] | [] = []) => current.send(chat.handle,chat.generation,
        {question,intent:"screen.help",attachments,operationMode:"auto"},randomUUID());
      domain=makeDomain();
      const auth = await domain.saveConnection({name:"GLM test fixture",agent:"claude",auth:"claude-custom",
        claudeCustomAuth:"bearer",endpoint,model:"glm-5.4",env:{ANTHROPIC_API_KEY:providerSecret}});
      const chat = await domain.open(scope,auth.id);
      const ordinary = await send(domain,chat,priorWebTurn);
      expect(ordinary.messages.at(-1)?.text).toBe("Ordinary native turn: ordinary");

      for (const recipe of [
        {kind:"search",label:"web_search",detail:stockQuery,allow:true},
        {kind:"fetch",label:"web_fetch",detail:stockURL,allow:true},
        {kind:"reject",label:"web_search",detail:stockQueryDenied,allow:false},
      ] as const) {
        turn=recipe.kind;
        const current = domain;
        const pending = send(current,chat,"Perform exactly one fixture operation: "+turn,[webBadge]);
        void pending.catch(()=>{});
        const approval = await Promise.race([
          vi.waitFor(async()=>{
            const card = (await current.permissions(chat.handle,chat.generation)).find(p=>p.label===recipe.label);
            if (!card) throw Error("Expected stock "+recipe.label+" approval");
            return card;
          },{timeout:12000}),
          pending.then(()=>undefined),
        ]);
        const inTurn = () => requests.filter(row=>row.kind===recipe.kind);
        expect(approval, JSON.stringify(inTurn().map(row=>[row.mode,row.body.tools?.map(tool=>tool.name)])))
          .toMatchObject({label:recipe.label,detail:expect.stringContaining(recipe.detail),mutates:false});
        expect(approval!.automatic).toBeUndefined();
        expect(inTurn().filter(row=>row.mode==="hosted" || row.mode==="page")).toHaveLength(0);
        expect(reads).toHaveBeenCalledTimes(turn==="reject" ? 1 : 0);
        await current.decide(chat.handle,chat.generation,approval!.id,recipe.allow);
        const result=await pending;
        expect(result.messages.at(-1)?.text).toBe("Ordinary native turn: "+turn);
        expect(result.messages.at(-1)?.toolActivity).toEqual([
          expect.objectContaining({name:recipe.label,state:recipe.allow?"completed":"failed"}),
        ]);
        const foreground = inTurn().filter(row=>row.mode==="foreground");
        expect(foreground[0]?.raw).toContain(priorWebTurn);
        expect(foreground[0]?.raw).toContain(webBadge.text);
        expect(foreground[0]?.body.tools?.map(tool=>tool.name)).toEqual(expect.arrayContaining(["WebFetch","WebSearch"]));
        const auxiliary=inTurn().filter(row=>row.mode==="hosted" || row.mode==="page");
        expect(auxiliary).toHaveLength(recipe.allow ? 1 : 0);
        if (recipe.allow)
          expect(foreground.at(-1)?.raw).toContain(recipe.kind==="search" ? "Synthetic QA result" : stockResult);
        if (recipe.kind==="search")
          expect(auxiliary[0]?.body.tools?.map(tool=>tool.name)).toEqual(["web_search"]);
        for (const request of auxiliary) {
          expect(request.raw).not.toContain(priorWebTurn);
          expect(request.raw).not.toContain(webBadge.text);
          expect(request.raw).not.toContain("user_id");
          expect(request.body.messages).toHaveLength(1);
          expect(request.raw).toContain(recipe.kind==="search" ? stockQuery : stockResult);
        }
        expect(await current.permissions(chat.handle,chat.generation)).toEqual([]);
      }
      expect(checks).toHaveBeenCalledOnce();
      expect(checks.mock.calls[0][0]).toBe("example.org");
      expect(reads).toHaveBeenCalledOnce();
      expect(reads.mock.calls[0][0]).toBe(stockURL);
      expect(ask.mock.calls.slice(1).every((call)=>!!call[1].claudeSession?.previous)).toBe(true);
      expect(ask.mock.calls.every(call=>call[1].claudeSession?.binding.conversationId===ask.mock.calls[0][1].claudeSession?.binding.conversationId)).toBe(true);
      domain.dispose();
      domain=makeDomain();
      const reopened = await domain.open(scope,auth.id);
      turn="after restart";
      expect(reopened.messages[0]?.text).toBe(priorWebTurn);
      const follow = await send(domain,reopened,"What was the first fixture marker?");
      expect(follow.messages.at(-1)?.text).toBe("Ordinary native turn: after restart");
      expect(ask.mock.calls.at(-1)![1].claudeSession?.previous).toBeDefined();
      const restored = requests.filter(row=>row.kind==="after restart");
      expect(restored.some(row=>row.mode==="foreground" && row.raw.includes(priorWebTurn))).toBe(true);
      expect(restored.some(row=>row.mode==="hosted" || row.mode==="page")).toBe(false);
      expect(await inspectNativeProfile(sessions,[providerSecret,...savedTokens],priorWebTurn)).toBe(true);
      expect(mcpCatalogues.flat()).not.toContain("web_search");
      expect(mcpCatalogues.flat()).not.toContain("web_fetch");
      expect(await readdir(project)).toEqual([]);
      expect(runner.command).not.toHaveBeenCalled();
    } finally {
      domain?.dispose();
      bridge.mockRestore();
      gate.mockRestore();
      mcp.mockRestore();
      await service.dispose();
      await rm(fixture,{recursive:true,force:true});
    }
  },120000,
);

it("reads effort metadata on the selected custom server without moving a saved key to a different destination", async () => {
  const { createDesktopAssistant } = await import("../src/main/assistant-composition");
  const root = await mkdtemp(path.join(await realpath(tmpdir()),"goga-model-metadata-"));
  const model = "vendor/glm-5.3[1m]";
  const requests: {url:string; headers:Headers}[] = [];
  let reply = () => Response.json({capabilities:{effort:{supported:true,high:{supported:true},low:{supported:false},xhigh:{supported:true}}}});
  const upstream: typeof fetch = async (url,init) => {
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(init?.body).toBeUndefined();
    requests.push({url:String(url),headers:new Headers(init?.headers)});
    return reply();
  };
  const service = new HostService({home:root,dataDir:root});
  const domain = await createDesktopAssistant({service,home:root,userData:root,appPath:root,resourcesPath:root,
    executable:"unused",privateRuntimeRoot:root,packaged:false,nativeClaude:{has:vi.fn(),assertConnected:vi.fn()},
    crypto:{seal:v=>Buffer.from(v).toString("base64"),open:v=>Buffer.from(v,"base64").toString()},customUpstream:upstream});
  try {
    const p = {endpoint,model};
    const {createAssistantReplyRouter} = await import("../src/host/assistant/opencode-reply-routing");
    const router = createAssistantReplyRouter(domain, {backend:domain,select:()=>false});
    const read = router.getClaudeCustomEffortCapabilities!;
    expect(await read({...p,apiKey:"draft-fixture"})).toEqual({status:"known",levels:["high","xhigh"]});
    expect(requests[0].url).toBe(endpoint+"/v1/models/vendor%2Fglm-5.3");
    expect(requests[0].headers.get("x-api-key")).toBe("draft-fixture");
    const saved = await domain.saveConnection({name:"fixture",agent:"claude",auth:"claude-custom",claudeCustomAuth:"bearer",
      ...p,env:{ANTHROPIC_API_KEY:"saved-fixture",UNRELATED_SECRET:"never-forward"}});
    const key = {connectionId:saved.id,claudeCustomAuth:"bearer" as const,...p};
    await read({...key,endpoint:endpoint+"/v1/"});
    expect(requests.at(-1)?.headers.get("authorization")).toBe("Bearer saved-fixture");
    for (const input of [{...key,endpoint:"https://elsewhere.example.org/anthropic"},{...key,endpoint:endpoint+"/another"},
        {...key,claudeCustomAuth:undefined},{...key,apiKey:null}]) {
      await read(input);
      const headers = requests.at(-1)!.headers;
      expect(headers.has("authorization") || headers.has("x-api-key")).toBe(false);
    }
    await read({...key,apiKey:"replaced-fixture"});
    expect(requests.at(-1)?.headers.get("authorization")).toBe("Bearer replaced-fixture");
    for (const request of requests) expect(JSON.stringify([...request.headers])).not.toContain("never-forward");

    reply = () => Response.json({capabilities:{effort:{supported:false}}});
    expect(await read(p)).toEqual({status:"known",levels:[]});
    for (const [response, expected] of [
      [()=>Response.json({id:model}), {status:"not-reported"}],
      [()=>Response.json({capabilities:{effort:{supported:true,low:{supported:false}}}}), {status:"not-reported"}],
      [()=>Response.json({capabilities:{effort:{low:{supported:"yes"}}}}), {status:"failed",reason:"invalid-response"}],
      [()=>new Response(null,{status:404}), {status:"failed",reason:"http",httpStatus:404}],
      [()=>new Response("secret echo",{status:401}), {status:"failed",reason:"http",httpStatus:401}],
      [()=>new Response(null,{status:503}), {status:"failed",reason:"http",httpStatus:503}],
      [()=>new Response("private response is not JSON"), {status:"failed",reason:"invalid-response"}],
      [()=>Response.json([]), {status:"failed",reason:"invalid-response"}],
      [()=>Response.json({success:true,data:null}), {status:"failed",reason:"invalid-response"}],
      [()=>Response.json({type:"error",error:{code:"secret",message:"private"}}), {status:"failed",reason:"server-error"}],
      [()=>Response.json({code:1001,msg:"Authentication parameter not received in Header, unable to authenticate",success:false}), {status:"failed",reason:"server-error",providerCode:1001}],
      [()=>Response.json({success:false,code:"1211",msg:"private",data:null}), {status:"failed",reason:"server-error",providerCode:1211}],
      [()=>Response.json({id:model,error:{code:12,message:"private"},capabilities:{effort:{supported:false}}}), {status:"failed",reason:"server-error",providerCode:12}],
      [()=>new Response(" ".repeat(70_000)), {status:"failed",reason:"too-large"}],
      [()=>{throw new Error("private network diagnostic");}, {status:"failed",reason:"network"}],
    ] as const) {
      reply = response;
      expect(await read(p)).toEqual(expected);
    }
    expect(await read({...p,endpoint:"https://127.0.0.1/v1"})).toEqual({status:"failed",reason:"invalid-request"});
  } finally { domain.dispose(); await rm(root,{recursive:true,force:true}); }
});

it("cancels an unfinished metadata response at the deadline without surfacing server data", async () => {
  const { discoverClaudeCustomEffort } = await import("../src/host/assistant/claude-custom-effort-capabilities");
  const expired = new AbortController();
  const partial = new TextEncoder().encode('{"capabilities":');
  const stop = vi.fn();
  const streaming = new ReadableStream<Uint8Array>({
    start: controller => controller.enqueue(partial),
    cancel: stop,
  });
  const query = {endpoint,model:"glm-5.3"};
  const pending = discoverClaudeCustomEffort(query,expired.signal, async () => new Response(streaming));
  await new Promise(resolve => setImmediate(resolve));
  expired.abort(new DOMException("private timeout", "TimeoutError"));
  expect(await Promise.race([pending, new Promise(resolve=>setTimeout(()=>resolve("timed out"),100))]))
    .toEqual({status:"failed",reason:"timeout"});
  expect(stop).toHaveBeenCalledOnce();
});
