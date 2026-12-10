import { expect, it, vi } from "vitest";
import { admissibleClaudeReadImages, claudeReadImageTurn } from "../src/host/assistant/claude-read-images";

const image = (media_type = "image/png", data = "TWE=") => ({type:"image",source:{type:"base64",media_type,data}});
const read = (id: unknown = "toolu_a", name = "Read") => ({type:"tool_use",name,id,input:{file_path:"/fixture/chart.png"}});
const result = (content:unknown, tool_use_id:unknown="toolu_a") => ({type:"tool_result",tool_use_id,content});
const assistant = (...content:unknown[]) => ({role:"assistant",content});
const user = (...content:unknown[]) => ({role:"user",content});

it("admits just native Read image blocks, across consecutive user messages and past newer turns", () => {
  const pictures = ["image/png","image/jpeg","image/gif","image/webp"].map(type=>image(type));
  const text={type:"text",text:"fixture"}, unsolicited=image();
  const messages=[assistant(read(),read("other","Bash")),user(text),user(result([text],"other")),
    user(result([text,...pictures])),assistant(text),user(unsolicited)];
  const allow=vi.fn(()=>true), allowed=admissibleClaudeReadImages(messages,allow);
  for(const picture of pictures) expect(allowed.has(picture)).toBe(true);
  expect(allowed.has(unsolicited)).toBe(false);
  expect(allowed.has(text)).toBe(false);
  expect(allow.mock.calls).toEqual([["toolu_a",3]]);
  expect(admissibleClaudeReadImages(messages,()=>false).has(pictures[0])).toBe(false);
});

it("rejects unattached, echoed, ambiguous and unsuccessful results without trusting names, order or location alone", () => {
  const img=image(), good=result([img]), request=assistant(read());
  for(const history of [
    [user(img)], [assistant(img)], [{role:"system",content:[img]}], [user(result([img]))],
    [user(good),request], [user(read()),user(good)], [request,assistant(good)], [request,user(img)],
    [request,assistant({type:"text",text:"later turn"}),user(good)], [request,user(result([img],"unrelated"))],
    [request,user({...good,is_error:true})],[request,user({...good,is_error:"false"})],
    [request,user(result([{type:"text",payload:img}]))], [request,user(result(img))],
    [assistant({...read(),type:"mcp_tool_use"}),user(good)], [assistant(read("toolu_a","mcp__fixture__Read")),user(good)],
    [assistant(read("toolu_a","read")),user(good)], [request,user(good),assistant(read("toolu_a","Bash"))],
    [request,user(good),user(good)], [assistant({...read(),input:img}),user(good)],
    [assistant({...read(),caller:{type:"code_execution_20250825",tool_id:"other"}}),user(good)],
  ]) expect(admissibleClaudeReadImages(history).has(img)).toBe(false);
  for(const id of [""," ","a\nb",null,{},2]){
    expect(admissibleClaudeReadImages([assistant(read(id)),user(result([img],id))]).has(img)).toBe(false);
  }
  expect(admissibleClaudeReadImages([request,user({...good,is_error:false})]).has(img)).toBe(true);
});

it("only accepts the unmodified inline base64 schema, and never reads a URL, file or decoded data", () => {
  const img=image(), src=img.source;
  for(const bad of [image("image/svg+xml"),image("IMAGE/JPEG"),{...img,type:"image_url"}, {...img,url:"fixture"},
    {...img,source:{...src,ref:"fixture"}},{...img,source:{...src,url:"https://example.invalid"}},
    {...img,source:{...src,type:"file",file_id:"file_a"}},{...img,source:{type:"url",url:"https://example.invalid"}},
    ...["","Q","===","a===","YW Jj","AAA!", "AA-=", "TR==","TWF=","TWE=\n"].map(x=>image("image/png",x))]){
    expect(admissibleClaudeReadImages([assistant(read()),user(result([bad]))]).has(bad)).toBe(false);
  }
  for(const data of ["TQ==","TWE=","TWFu"]){
    const ok=image("image/jpeg",data);
    expect(admissibleClaudeReadImages([assistant(read()),user(result([ok]))]).has(ok)).toBe(true);
  }
});

it("binds images to the exact granted native Read on a fresh turn, never to the current tool catalog", () => {
  const turn=claudeReadImageTurn(), dropped=image(), allowed=image();
  const msg=user({type:"text",text:"unique request"});
  const messages=[msg,assistant(read("denied")),user(result([dropped],"denied")),
    assistant(read("accepted")),user(result([allowed],"accepted"))];
  turn.begin("unique request",false);
  expect([...turn.parts(messages)]).toEqual([]);
  turn.approve("accepted");
  expect([...turn.parts(messages)]).toEqual([allowed]);
  expect(claudeReadImageTurn().parts(messages).size).toBe(0);
});

it("on restored native chat, trusts only earlier Read results before this turn's exact packet", () => {
  for(const packet of [{role:"user",content:"new packet"},user({type:"text",text:"new packet"})]){
    const turn=claudeReadImageTurn(), before=image(), after=image(), unsolicited=image();
    const messages=[assistant(read("past")),user(result([before],"past"),unsolicited),
      packet,assistant(read("present")),user(result([after],"present"))];
    turn.begin("old packet",true);
    expect(turn.parts(messages).size).toBe(0);
    turn.begin("new packet",false);
    expect(turn.parts(messages).size).toBe(0);
    turn.begin("new packet",true);
    expect([...turn.parts(messages)]).toEqual([before]);
    turn.approve("present");
    expect([...turn.parts(messages)]).toEqual([before,after]);
  }
});
