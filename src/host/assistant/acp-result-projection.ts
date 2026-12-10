// Native tools return their data to the model in the harness. ACP additionally
// echoes it to the UI. Scan only oversized UI copies; never build an AST or
// concatenate a string proportional to a result. Keep the bounded envelope,
// validate JSON syntax and adjudicate the message *after* its last key. This
// matters because JSON object order is not an authority boundary.
import {StringDecoder} from "node:string_decoder";
import {maskAssistantSecrets} from "./env-secret-values";

const previewChars=8192;
type Role="root"|"params"|"update"|"meta"|"terminal"|"exit"|"claudeCode"|"input"|"locations"|"location"|"blocks"|"item"|"inner"|"other";
type State="first"|"key"|"colon"|"value"|"after";
type Scope={obj:boolean;state:State;role:Role;next:string;keys?:Set<string>};
type Scalar={key:boolean;field?:string;prefix:string;truncated:boolean;limit:number};
type Leaf=string|boolean|number|null;
// Only these diagnostic fields have consumers in Desktop. Never collect file
// content, the data of an image, or unrecognised provider extensions. No output
// field can grant authority. A fresh control frame is always required for that.
const schema:Record<Role,readonly string[]>={
  root:["id","jsonrpc","method","params"],params:["sessionId","update"],
  update:["sessionUpdate","toolCallId","status","kind","name","title","asyncTaskId","state","outputFilePath","_meta","rawInput","rawOutput","content","locations"],
  meta:["terminal_output","terminal_exit","is_mcp_tool_call","claudeCode"],claudeCode:["mcpServer"],
  terminal:["data","terminal_id"],exit:["terminal_id","exit_code","signal"],
  input:["file_path","path","command","skill","pattern","query"],locations:[],location:["path"],
  blocks:["type"],item:["content"],inner:["type","text"],other:[],
};
const containers:Record<string,Role>={"root.params":"params","params.update":"update","update._meta":"meta",
  "meta.claudeCode":"claudeCode","meta.terminal_output":"terminal","meta.terminal_exit":"exit","update.rawInput":"input",
  "update.content":"blocks","update.locations":"locations","item.content":"inner"};
const special=/["\\\u0000-\u001f]/g, bareChars=/[0-9a-zA-Z.+-]+/y, white=/[ \t\r]+/y;
function invalid():never{throw Error("Malformed ACP JSON");}

/** Validate arbitrary-width scalar numbers incrementally without collecting
 * their digits, even when a retained output contains a JSON number. */
class Atom {
  private readonly literal:string;
  private state:string;
  private at=0;
  constructor(first:string){this.literal=first==="t"?"true":first==="f"?"false":first==="n"?"null":"";this.state="start";}
  read(s:string){
    if(this.literal){
      if(this.literal.slice(this.at,this.at+s.length)!==s)invalid();this.at+=s.length;return;
    }
    for(const c of s){
      const digit=c>="0"&&c<="9";
      switch(this.state){
      case "start":if(c==="-"){this.state="minus";break;} // falls through
      case "minus":if(!digit)invalid();this.state=c==="0"?"zero":"digits";break;
      case "digits":if(digit)break; // falls through
      case "zero":if(c===".")this.state="point";else if(c==="e"||c==="E")this.state="exp";else invalid();break;
      case "point":if(!digit)invalid();this.state="fraction";break;
      case "fraction":if(!digit){if(c==="e"||c==="E")this.state="exp";else invalid();}break;
      case "exp":if(c==="+"||c==="-"){this.state="sign";break;} // falls through
      case "sign":if(!digit)invalid();this.state="exponent";break;
      case "exponent":if(!digit)invalid();break;
      }
    }
  }
  end(){if(this.literal?this.at!==this.literal.length:!["zero","digits","fraction","exponent"].includes(this.state))invalid();}
}
export class AcpResultProjection {
  private decoder=new StringDecoder("utf8");
  private stack:Scope[]=[];
  private rootSeen=false;
  private fields=new Map<string,Leaf>();
  private present=new Set<string>();
  private locations=0;
  private blocks=0;
  private string?:Scalar;
  private escape:string|undefined;
  private atom?:{lex:Atom;field?:string;value:string};
  constructor(private readonly secrets:readonly string[]){}
  private snippet(s:Scalar,raw:string){
    if(!s.limit||s.truncated)return;
    const left=s.limit-s.prefix.length;
    if(raw.length<=left)s.prefix+=raw;
    else {if(raw[0]!=="\\")s.prefix+=raw.slice(0,left);s.truncated=true;}
  }
  private start(c:string) {
    const p=this.stack.at(-1);let role:Role="other",field:string|undefined;
    if(!p){if(this.rootSeen)invalid();this.rootSeen=true;role="root";}
    else{
      if(p.state!=="value"&&(p.obj||p.state!=="first"))invalid();
      p.state="after";
      if(!p.obj){
        if(p.role==="locations"){this.locations=Math.min(2,this.locations+1);if(this.locations===1)role="location";}
        if(p.role==="blocks"){this.blocks=Math.min(2,this.blocks+1);if(this.blocks===1)role="item";}
      }else if(p.next){
        field=p.role+"."+p.next;role=containers[field]??"other";
        this.present.add(field);
      }
    }
    return {role,field};
  }
  private stringEnd(s:Scalar) {
    const p=this.stack.at(-1);
    if(s.key){
      if(!p)invalid();
      const name=!s.truncated&&s.limit?JSON.parse('"'+s.prefix+'"'):"";
      p.next=schema[p.role].includes(name)?name:"";p.state="colon";
      if(p.next){p.keys??=new Set();if(p.keys.has(p.next))invalid();p.keys.add(p.next);}
      return;
    }
    if(!s.field)return;
    let v=JSON.parse('"'+s.prefix+'"') as string;
    if(s.truncated){
      if(!["update.rawOutput","terminal.data","inner.text"].includes(s.field))return;
      // Mask full matches first. The final prefix might end halfway through
      // a marked value; discard lookahead before retaining this excerpt.
      v=maskAssistantSecrets(v,this.secrets);
      if(this.secrets.length)v=v.slice(0,Math.max(0,v.length-this.secrets.reduce((n,x)=>Math.max(n,x.length),0)));
      if(/[\ud800-\udbff]$/u.test(v))v=v.slice(0,-1);
      v+="…";
    }
    this.fields.set(s.field,v);
  }
  private atomEnd(){
    const a=this.atom!;a.lex.end();
    if(a.field&&a.value.length&&a.value.length<32)this.fields.set(a.field,JSON.parse(a.value));
    this.atom=undefined;
  }
  private scan(s:string){
    let i=0;
    while(i<s.length){
      if(this.string){
        const str=this.string;
        if(this.escape!==undefined){
          const c=s[i++];this.escape+=c;
          if(this.escape==="\\u" || (this.escape.startsWith("\\u") && /^[0-9a-f]$/i.test(c)&&this.escape.length<6))continue;
          if(!/^\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})$/.test(this.escape))invalid();
          this.snippet(str,this.escape);this.escape=undefined;continue;
        }
        special.lastIndex=i;const hit=special.exec(s),end=hit?.index??s.length;
        if(end!==i)this.snippet(str,s.slice(i,end));i=end;
        if(!hit)continue;i++;
        if(hit[0]==="\\"){this.escape="\\";continue;}
        if(hit[0]!=='"')invalid();
        this.string=undefined;this.stringEnd(str);continue;
      }
      if(this.atom){
        bareChars.lastIndex=i;const run=bareChars.exec(s);
        if(run){this.atom.lex.read(run[0]);if(this.atom.field&&this.atom.value.length<32)this.atom.value+=run[0].slice(0,32-this.atom.value.length);i+=run[0].length;continue;}
        this.atomEnd();continue;
      }
      white.lastIndex=i;const ws=white.exec(s);if(ws){i+=ws[0].length;continue;}
      const c=s[i++],p=this.stack.at(-1);
      if(c==="}"||c==="]"){
        if(!p || (c==="}")!==p.obj || (p.state!=="first"&&p.state!=="after"))invalid();
        this.stack.pop();continue;
      }
      if(c===":"||c===","){
        if(!p || p.state!==(c===":"?"colon":"after"))invalid();
        p.state=c===":"?"value":p.obj?"key":"value";continue;
      }
      if(p?.obj&&(p.state==="first"||p.state==="key")){
        if(c!=='"')invalid();
        this.string={key:true,prefix:"",truncated:false,limit:schema[p.role].length?64:0};continue;
      }
      const {role,field}=this.start(c);
      if(c==='"'){
        this.string={key:false,field,prefix:"",truncated:false,limit:field?previewChars:0};continue;
      }
      if(c==="{"||c==="["){
        this.stack.push({role,obj:c==="{",state:"first",next:""});continue;
      }
      if(!/[0-9tfn-]/.test(c))invalid();
      const lex=new Atom(c);lex.read(c);this.atom={lex,field,value:field?c:""};
    }
  }
  append(fragment:Buffer){
    // Bound work chunks even if a synthetic producer writes one giant Buffer.
    for(let i=0;i<fragment.length;i+=65536)this.scan(this.decoder.write(fragment.subarray(i,i+65536)));
  }
  finish():Buffer{
    this.scan(this.decoder.end());
    if(this.atom)this.atomEnd();
    if(!this.rootSeen||this.stack.length||this.string)invalid();
    const has=(path:string)=>this.present.has(path),get=(path:string)=>this.fields.get(path);
    if(has("root.id")||get("root.jsonrpc")!=="2.0"||get("root.method")!=="session/update")invalid();
    const pick=(role:Role,names:readonly string[])=>Object.fromEntries(names.flatMap(n=>{
      const key=role+"."+n;return this.fields.has(key)?[[n,get(key)]]:[];
    }));
    const update:Record<string,unknown>=pick("update",["sessionUpdate","toolCallId","status","kind","title","name","asyncTaskId","state","outputFilePath","rawOutput"]);
    if(update.sessionUpdate==="tool_call"&&!update.title)update.title="Native tool";
    if(has("update.rawInput")){
      const input=pick("input",schema.input);
      // A present, undisplayable file argument must never be inferred from a location.
      if(has("input.file_path")&&!Object.hasOwn(input,"file_path"))input.file_path=null;
      update.rawInput=input;
    }
    if(has("update.rawOutput")&&!Object.hasOwn(update,"rawOutput"))update.rawOutput=null;
    if(has("update.locations"))update.locations=this.locations===1&&typeof get("location.path")==="string"?[{path:get("location.path")}]:[];
    if(has("update.content")){
      if(get("blocks.type")==="image")update.content={type:"image"};
      else if(typeof get("inner.text")==="string"&&get("inner.type")==="text")
        update.content=[{type:"content",content:{type:"text",text:get("inner.text")}}];
      else update.content=[];
    }
    if(has("update._meta")){
      const meta:Record<string,unknown>=pick("meta",["is_mcp_tool_call"]);
      if(has("claudeCode.mcpServer"))meta.claudeCode={mcpServer:true};
      if(has("meta.terminal_exit"))meta.terminal_exit=pick("exit",schema.exit);
      if(has("meta.terminal_output"))meta.terminal_output=pick("terminal",schema.terminal);
      update._meta=meta;
    }
    return Buffer.from(JSON.stringify({jsonrpc:"2.0",method:"session/update",params:{sessionId:get("params.sessionId"),update}}));
  }
}
