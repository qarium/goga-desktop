import { claudeBashTerminalOutput, claudeBashTerminalResult } from "../src/host/assistant/claude-native-acp-approval";
import { PassThrough } from "node:stream";
import { expect, it, vi } from "vitest";
import { privateAcpStream } from "../src/host/assistant/private-stream";

const secret = "marked-test-value-never-display";
const toolUpdate = (rawOutput: unknown) => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "fixture-session",
    update: {sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: "completed", rawOutput},
  },
});
const request = (command: string) => ({
  jsonrpc: "2.0", id: 7, method: "session/request_permission",
  params: { sessionId: "fixture-session",
    toolCall: {toolCallId: "fixture-tool", kind: "execute", status: "pending", rawInput: {command}},
    options: [{optionId: "allow", name: "Approve", kind: "allow_once"}] },
});

function fixture(secrets: readonly string[]) {
  const input = new PassThrough(), output = new PassThrough();
  const stream = privateAcpStream(input,output,() => {},undefined,true,secrets);
  let replies = "";
  output.setEncoding("utf8").on("data", (data: string) => { replies += data; });
  return {
    writer: stream.writable.getWriter(),
    reader: stream.readable.getReader(),
    write: (frame: unknown) => input.write(JSON.stringify(frame) + "\n"),
    close: () => {input.end(); output.end();},
    replies: () => replies,
  };
}

it("masks exactly marked Claude tool output before dispatch, keeping structured result and call identity", async () => {
  const f = fixture([secret]);
  try {
    f.write(toolUpdate({stdout: "ok " + secret, stderr: [secret], nested: {[secret]: 1}, exitCode: 7}));
    const {value} = await f.reader.read();
    expect(value).toMatchObject({params: {sessionId:"fixture-session",update:{
      toolCallId:"fixture-tool", status:"completed",
      rawOutput:{stdout:"ok [redacted]", stderr:["[redacted]"], nested:{}, exitCode:7},
    }}});
    expect(JSON.stringify(value)).not.toContain(secret);
  } finally { f.close(); }
});

it("declines a protected input rather than masking a command the user would be asked to approve", async () => {
  const f = fixture([secret]);
  try {
    f.write(request("echo " + secret));
    f.write(request("printf NOPASSWD"));
    const {value} = await f.reader.read();
    expect(value).toMatchObject(request("printf NOPASSWD"));
    expect(JSON.parse(f.replies())).toEqual({jsonrpc:"2.0",id:7,result:{outcome:{outcome:"cancelled"}}});
  } finally { f.close(); }
});

it("does not guess secrets in ordinary output", async () => {
  const f = fixture([secret]);
  try {
    const ordinary = toolUpdate({stdout:"Defaults:goga NOPASSWD: /usr/bin/apt-get", exitCode:0});
    f.write(ordinary);
    expect((await f.reader.read()).value).toEqual(ordinary);
  } finally { f.close(); }
});

it("preserves an attested stock Claude tool name through ACP schema parsing", async () => {
  const f = fixture([secret]);
  try {
    const incoming = request("printf plain");
    const meta = {gogaDesktopClaudeNativeToolName:"Bash"};
    f.write({...incoming, params:{...incoming.params, toolCall:{
      ...incoming.params.toolCall, name:"WebSearch", kind:"fetch", _meta:meta,
    }}});
    expect((await f.reader.read()).value).toMatchObject({params:{toolCall:{_meta:{
      gogaDesktopClaudeNativeToolName:"WebSearch",
    }}}});
    f.write({...incoming, id:8, params:{...incoming.params, toolCall:{
      ...incoming.params.toolCall, name:"Bash", _meta:{...meta,is_mcp_tool_call:true},
    }}});
    const {value} = await f.reader.read();
    expect(value).toMatchObject({params:{toolCall:{_meta:{is_mcp_tool_call:true}}}});
    expect(JSON.stringify(value)).not.toContain("gogaDesktopClaudeNativeToolName");
  } finally { f.close(); }
});

it("uses the pinned Claude terminal report for the approved Bash invocation, not text printed by a command", () => {
  const id = "tool-call-42";
  const update = (exit: number|null, data: string, terminal = id) => ({
    toolCallId:id, status:"completed", rawOutput:"Exit code 99\nnot the terminal report",
    _meta:{terminal_output:{terminal_id:terminal,data},terminal_exit:{terminal_id:terminal,exit_code:exit,signal:null}},
  });
  expect(claudeBashTerminalResult(update(0,"Exit code 23\nprivate: "+secret),[secret]))
    .toEqual({result:"Exit code 23\nprivate: [redacted]",exitCode:0});
  expect(claudeBashTerminalResult({...update(37,"failure details"),status:"failed"},[]))
    .toEqual({result:"failure details",exitCode:37});
  expect(claudeBashTerminalResult(update(null,"non-numeric outcome"),[]).exitCode).toBeUndefined();
  expect(claudeBashTerminalResult(update(0,"other call", "another"),[]).result).not.toBe("other call");
  expect(claudeBashTerminalResult(update(0,"other call", "another"),[]).exitCode).toBeUndefined();
  expect(claudeBashTerminalResult({...update(0,""),_meta:{}},[]).exitCode).toBeUndefined();
  expect(claudeBashTerminalResult(update(0,""),[]).exitCode).toBe(0);
});

it("retains the separate masked output frame until the same native Bash terminal exits", () => {
  const frame={ toolCallId:"b-2", _meta:{terminal_output:{terminal_id:"b-2",data:"stdout: "+secret}} };
  const output=claudeBashTerminalOutput(frame,[secret]);
  expect(output).toBe("stdout: [redacted]");
  expect(claudeBashTerminalOutput({...frame,toolCallId:"b-1"},[secret])).toBeUndefined();
  const done={toolCallId:"b-2",status:"failed",_meta:{terminal_exit:{terminal_id:"b-2",exit_code:17,signal:null}}};
  expect(claudeBashTerminalResult(done,[secret],output)).toEqual({result:"stdout: [redacted]",exitCode:17});
});

it("routes only minimal native shell lifecycle evidence outside the base ACP schema", async()=>{
  const input=new PassThrough(), output=new PassThrough(), events:unknown[]=[];
  const stream=privateAcpStream(input,output,()=>{},undefined,true,[secret],event=>events.push(event));
  const reader=stream.readable.getReader();
  const write=(update:Record<string,unknown>)=>input.write(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}})+"\n");
  write({sessionUpdate:"async_task_spawned",asyncTaskId:"job1",toolCallId:"c",canStop:true,taskType:"shell",
    outputFilePath:"/must-not-be-read",description:secret});
  write({sessionUpdate:"async_task_state_update",asyncTaskId:"job1",state:"completed",summary:secret});
  write({sessionUpdate:"async_task_spawned",asyncTaskId:secret,toolCallId:"other",canStop:true,taskType:"shell"});
  input.write(JSON.stringify(toolUpdate({stdout:"ordinary tool response"}))+"\n");
  try {
    const ordinary=await reader.read();expect(ordinary.value).toMatchObject({params:{update:{sessionUpdate:"tool_call_update"}}});
    expect(events).toEqual([{sessionId:"s",id:"job1",kind:"start",toolCallId:"c"},
      {sessionId:"s",id:"job1",kind:"finished",state:"completed"}]);
    expect(JSON.stringify(events)).not.toContain(secret);
  } finally {input.end();output.end();}
});

it("joins sparse native permission frames to the attested open call, without copying an earlier rawInput or guessing from titles", async()=>{
  const f=fixture([]);
  const event=(sessionId:string, update:Record<string,unknown>)=>({jsonrpc:"2.0",method:"session/update",params:{sessionId, update}});
  const minimal=(sessionId:string)=>({jsonrpc:"2.0",id:7,method:"session/request_permission",params:{sessionId,
    toolCall:{toolCallId:"b",title:"not an authority",rawInput:{command:"true",timeout:0}},
    options:[{optionId:"once",name:"Allow",kind:"allow_once"}]}});
  try {
    f.write(event("s",{sessionUpdate:"tool_call",toolCallId:"b",name:"Bash",status:"pending",kind:"execute",title:"shell",content:[]}));
    await f.reader.read();
    f.write(event("s",{sessionUpdate:"tool_call_update",toolCallId:"b",rawInput:{command:"stale"}}));
    await f.reader.read();
    f.write(minimal("s"));
    expect((await f.reader.read()).value).toMatchObject({params:{toolCall:{
      kind:"execute",status:"pending",rawInput:{command:"true",timeout:0},_meta:{gogaDesktopClaudeNativeToolName:"Bash"}}}});
    f.write(minimal("other"));
    expect(JSON.stringify((await f.reader.read()).value)).not.toContain("gogaDesktopClaudeNativeToolName");
    f.write(event("s",{sessionUpdate:"tool_call_update",toolCallId:"b",status:"completed"}));
    await f.reader.read();f.write(minimal("s"));
    expect(JSON.stringify((await f.reader.read()).value)).not.toContain("gogaDesktopClaudeNativeToolName");
  } finally { f.close(); }
});

it.each(["Write","Edit"])("recovers only the native %s snippet from its same-call diff; conflicting raw arguments never get overwritten",async(name)=>{
  const f=fixture([]), file="/tmp/public-demo";
  const base={toolCallId:"f",sessionUpdate:"tool_call",title:"preparing",status:"pending",name,kind:"edit",content:[]};
  const update=(frame:Record<string,unknown>)=>f.write({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:frame}});
  const request=(input:Record<string,unknown>)=>f.write({jsonrpc:"2.0",id:7,method:"session/request_permission",params:{
    sessionId:"s",toolCall:{toolCallId:"f",title:"review",rawInput:input},options:[{optionId:"once",name:"Allow",kind:"allow_once"}]}});
  try{
    update(base);await f.reader.read();
    update({toolCallId:"f",sessionUpdate:"tool_call_update",rawInput:{file_path:file},
      content:[{type:"diff",path:file,oldText:name==="Edit"?"before":null,newText:"after"}]});await f.reader.read();
    request({file_path:file});
    expect((await f.reader.read()).value).toMatchObject({params:{toolCall:{rawInput:
      name==="Edit"?{file_path:file,old_string:"before",new_string:"after"}:{file_path:file,content:"after"}}}});
    request({file_path:file,...(name==="Edit"?{new_string:"mismatch"}:{content:"mismatch"})});
    expect((await f.reader.read()).value).toMatchObject({params:{toolCall:{rawInput:name==="Edit"?{new_string:"mismatch"}:{content:"mismatch"}}}});
  }finally{f.close();}
});

it("does not report AIR's generic 1 as a real code: reads the CLI failure header for that same native terminal only",()=>{
 const id="test", frame={toolCallId:id,status:"failed",_meta:{terminal_exit:{terminal_id:id,exit_code:1,signal:null}}};
 expect(claudeBashTerminalResult(frame,[],"Exit code 33\nExit code 71\ntest output",true).exitCode).toBe(33);
 expect(claudeBashTerminalResult(frame,[],"not granted",true).exitCode).toBeUndefined();
 expect(claudeBashTerminalResult({...frame,status:"completed",_meta:{terminal_exit:{terminal_id:id,exit_code:0,signal:null}}},[],"Exit code 71",true).exitCode).toBe(0);
 expect(claudeBashTerminalResult({...frame,_meta:{terminal_exit:{terminal_id:"other",exit_code:1,signal:null}}},[],"Exit code 33",true).exitCode).toBeUndefined();
});

it("retains only a native Claude prompt's actual ACP auth code, never the raw message or data", async () => {
  const f = fixture([secret]);
  try {
    const send = async (id:number,method:string,code:number) => {
      await f.writer.write({jsonrpc:"2.0",id,method,params:{}});
      f.write({jsonrpc:"2.0",id,error:{code,message:secret,data:{secret,claudeAuthRequired:true}}});
      const {value} = await f.reader.read();
      expect(JSON.stringify(value)).not.toContain(secret);
      return value;
    };
    expect(await send(1,"session/prompt",-32000)).toMatchObject({error:{code:-32000,message:"Claude authentication required"}});
    expect(await send(2,"session/prompt",-32603)).toMatchObject({error:{message:"Agent request failed"}});
    expect(await send(3,"session/load",-32000)).toMatchObject({error:{message:"Agent request failed"}});
  } finally { f.close(); }
});

function largeReadFixture() {
  const input=new PassThrough(), output=new PassThrough(), invalid=vi.fn(), limited=vi.fn();
  const source=privateAcpStream(input,output,invalid,undefined,true,[],undefined,undefined,limited);
  // Consume until EOF as the actual SDK does, including the text frame after the image.
  const seen: unknown[]=[];
  const done=(async()=>{ const reader=source.readable.getReader(); for(;;) {
    const value=await reader.read(); if(value.done)return; seen.push(value.value);
  }})();
  const encode=(update:object)=>Buffer.from(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update}})+"\n");
  const start=encode({sessionUpdate:"tool_call",toolCallId:"r",name:"Read",status:"pending",kind:"read",title:"Read",rawInput:{file_path:"diagram.png"}});
  const final=encode({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Диаграмма готова"}});
  return {input,output,invalid,limited,seen,done,start,encode,final};
}

it("receives large native tool images in pieces, preserving Read completion and the next answer without forwarding the UI copies",async()=>{
  const f=largeReadFixture(),data=Buffer.alloc(410*1024,187).toString("base64");
  const body=f.encode({sessionUpdate:"tool_call_update",toolCallId:"r",status:"completed",
    content:[{type:"content",content:{type:"image",mimeType:"image/png",data}}],
    rawOutput:[{type:"image",source:{type:"base64",media_type:"image/png",data}}]});
  f.input.write(f.start);
  for(let i=0;i<body.length;i+=3179)f.input.write(body.subarray(i,i+3179));
  f.input.end(f.final);await f.done;
  expect(f.invalid).not.toHaveBeenCalled();expect(f.limited).not.toHaveBeenCalled();
  expect(f.seen).toHaveLength(3);
  expect(f.seen[1]).toMatchObject({params:{update:{toolCallId:"r",status:"completed"}}});
  expect(f.seen[2]).toMatchObject({params:{update:{content:{text:"Диаграмма готова"}}}});
  expect(Buffer.byteLength(JSON.stringify(f.seen))).toBeLessThan(1500);
});

it("does not charge already-consumed tool receipts against later calls or repeat any call after 8 MiB",async()=>{
  const f=largeReadFixture(),data=Buffer.alloc(215*1024,171).toString("base64");
  for(let i=0;i<32;i++){
    f.input.write(f.start);
    f.input.write(f.encode({sessionUpdate:"tool_call_update",toolCallId:"r",status:"completed",
      content:[{type:"content",content:{type:"image",mimeType:"image/png",data}}]}));
  }
  f.input.end(f.final);await f.done;
  expect(f.invalid).not.toHaveBeenCalled();expect(f.limited).not.toHaveBeenCalled();
  expect(f.seen).toHaveLength(65);expect(Buffer.byteLength(JSON.stringify(f.seen))).toBeLessThan(30000);
});

it.each(["request","invalid"])("never treats oversized %s as an image receipt or rewrites a request for approval",async(which)=>{
  const f=largeReadFixture(), large="x".repeat(513*1024);
  f.input.write(f.start);
  f.input.write(which==="invalid"?large+"\n":JSON.stringify({...request(large),params:{...request(large).params,sessionId:"s"}})+"\n");
  f.input.end(f.final);await f.done;
  expect(f.limited).toHaveBeenCalledTimes(1);expect(f.seen).toHaveLength(1);
});

it("backpressures a coalesced pipe chunk and delivers its remaining frames in order at EOF",async()=>{
  const input=new PassThrough(),out=new PassThrough(),invalid=vi.fn();
  const stream=privateAcpStream(input,out,invalid,undefined,true), reader=stream.readable.getReader();
  const make=(text:string)=>JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s",update:{
    sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}})+"\n";
  const all=Buffer.from(make("A 🗺️")+make("B")+make("C"));
  const split=all.indexOf(Buffer.from("🗺"))+1;
  input.write(all.subarray(0,split));input.end(all.subarray(split));
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(input.isPaused()).toBe(true);
  for(const text of ["A 🗺️","B","C"])
    expect((await reader.read()).value).toMatchObject({params:{update:{content:{text}}}});
  expect((await reader.read()).done).toBe(true);expect(invalid).not.toHaveBeenCalled();
});

it("bounds the fragmented frame before copying the over-limit fragment, and resets the budget after take",async()=>{
  const {AcpFrameBuffer}=await import("../src/host/assistant/acp-frames");
  const framed=new AcpFrameBuffer(6);
  expect(framed.append(Buffer.from("abc"))).toBe(true);
  expect(framed.append(Buffer.from("de"))).toBe(true);
  expect(framed.append(Buffer.from("fg"))).toBe(false);expect(framed.bytes).toBe(5);
  expect(framed.append(Buffer.from("f"))).toBe(true);
  expect(framed.take().toString()).toBe("abcdef");expect(framed.bytes).toBe(0);
  expect(framed.append(Buffer.from("again"))).toBe(true);
});

it("dispatches the preceding native receipt before a later corrupt/oversized row in the same pipe chunk can close the turn",async()=>{
  const {ClientSideConnection}=await import("@agentclientprotocol/sdk");
  const input=new PassThrough(),out=new PassThrough(),order:string[]=[];
  const stream=privateAcpStream(input,out,()=>order.push("invalid"),undefined,true,[],undefined,undefined,()=>order.push("limit"));
  const client=new ClientSideConnection(()=>({sessionUpdate:async({update})=>{order.push(update.sessionUpdate);},
    requestPermission:async()=>({outcome:{outcome:"cancelled"}})}),stream);
  await new Promise<void>(resolve=>setImmediate(resolve));
  input.end(Buffer.from(JSON.stringify(toolUpdate("hello"))+"\n"+"X".repeat(513*1024)+"\n"));
  await client.closed;
  expect(order).toEqual(["tool_call_update","limit"]);
});

it("projects tool results of any size, even when the envelope identifying the tool follows its output",async()=>{
  const f=largeReadFixture();
  f.input.write('{"params":{"update":{"rawOutput":"');
  const block=Buffer.alloc(64*1024,97);
  for(let n=0;n<1050;n++){if(!f.input.write(block))await new Promise<void>(r=>f.input.once("drain",r));}
  f.input.write('","toolCallId":"g","name":"Grep","status":"completed","sessionUpdate":"tool_call_update"},"sessionId":"s"},"method":"session/update","jsonrpc":"2.0"}\n');
  f.input.end(f.final);await f.done;
  expect(f.limited).not.toHaveBeenCalled();expect(f.invalid).not.toHaveBeenCalled();
  expect(f.seen).toHaveLength(2);expect(f.seen[0]).toMatchObject({params:{update:{toolCallId:"g",status:"completed"}}});
  expect(Buffer.byteLength(JSON.stringify(f.seen))).toBeLessThan(32*1024);
},20000);

it("preserves a bounded Bash preview and the exact native exit receipt past a large terminal payload",async()=>{
  const f=largeReadFixture(),many="x".repeat(600_000);
  f.input.write(f.encode({_meta:{terminal_output:{data:"hello:"+many,terminal_id:"c"},
    terminal_exit:{exit_code:12,signal:null,terminal_id:"c"}},rawOutput:"Exit code 12\n"+many,
    status:"failed",toolCallId:"c",sessionUpdate:"tool_call_update"}));
  f.input.end(f.final);await f.done;expect(f.seen).toHaveLength(2);expect(f.limited).not.toHaveBeenCalled();
  const {result,exitCode}=claudeBashTerminalResult((f.seen[0] as any).params.update,[]);
  expect(exitCode).toBe(12);expect(result).toMatch(/^hello:/);expect(result!.length).toBeLessThan(16384);
});

it("keeps result-shaped bytes in an oversized permission from becoming consent, including when id and method come last",async()=>{
  const f=largeReadFixture();
  f.input.end(JSON.stringify({params:{update:{sessionUpdate:"tool_call_update",status:"completed",toolCallId:"r",rawOutput:"x".repeat(900000)},
    ...request("ls").params},method:"session/request_permission",id:7,jsonrpc:"2.0"})+"\n");
  await f.done;expect(f.seen).toHaveLength(0);expect(f.limited).toHaveBeenCalledOnce();
});

it("does not charge duplicated source text, title, metadata or a long location list to a completed Write",async()=>{
  const f=largeReadFixture(),many="x".repeat(700000);
  f.input.write(f.encode({rawInput:{content:many,file_path:"diagram.html"},_meta:{arbitrary:many},title:many,
    locations:[{path:"diagram.html"},{path:many}],toolCallId:"w",sessionUpdate:"tool_call_update",name:"Write",status:"completed"}));
  f.input.end(f.final);await f.done;
  expect(f.seen).toHaveLength(2);expect(f.limited).not.toHaveBeenCalled();
  expect(f.seen[0]).toMatchObject({params:{update:{status:"completed",rawInput:{file_path:"diagram.html"}}}});
  expect(Buffer.byteLength(JSON.stringify(f.seen))).toBeLessThan(32000);
});

it("projects fragmented JSON syntax, not field-looking text or escaped markup in tool data",async()=>{
  const {AcpResultProjection}=await import("../src/host/assistant/acp-result-projection");
  const data=new AcpResultProjection([]);
  const msg={params:{update:{
    rawOutput:[{noise:'À🗺 "id":13,"method":"session/request_permission"',nested:[true,null,24.57e-4,{},[]]}],
    sessionUpdate:"tool_call_update",status:"completed",name:"Write",toolCallId:"s",rawInput:{file_path:"quoted-🗺.txt",content:"private"}},
    sessionId:"s"},method:"session/update",jsonrpc:"2.0"};
  const wire=Buffer.from(JSON.stringify(msg).replace('"rawOutput"','"raw\\u004futput"'));
  for(const byte of wire)data.append(Buffer.of(byte));
  const result=JSON.parse(data.finish().toString("utf8"));
  expect(result.params.update).toMatchObject({toolCallId:"s",rawOutput:null,rawInput:{file_path:"quoted-🗺.txt"}});
  expect(result.id).toBeUndefined();expect(JSON.stringify(result)).not.toContain("private");
  const malformed=new AcpResultProjection([]);
  expect(()=>{malformed.append(Buffer.from(JSON.stringify(msg).replace("0.002457","not-json").replace('"private"','"\\U0000"')));malformed.finish();}).toThrow();
});

it("does not expose a marked value or its trailing prefix when clipping a native terminal preview",async()=>{
  const {AcpResultProjection}=await import("../src/host/assistant/acp-result-projection");
  const data=new AcpResultProjection([secret]);
  const commandOutput="shell "+secret+" "+"z".repeat(8192-("shell "+secret+" ").length-9)+secret.repeat(2)+"more".repeat(200000);
  const msg=toolUpdate(commandOutput);data.append(Buffer.from(JSON.stringify(msg)));
  const raw=JSON.parse(data.finish().toString("utf8")).params.update.rawOutput;
  expect(raw).toContain("[redacted]");expect(raw).not.toContain(secret.slice(0,9));expect(raw).toMatch(/…$/);
});
