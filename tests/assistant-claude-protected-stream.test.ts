import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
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
