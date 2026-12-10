import { isNativeReadImageData } from "./native-read-image-format";

const record = (v:unknown):v is Record<string,unknown> => typeof v==="object" && v!==null && !Array.isArray(v);
const callId = (v:unknown):v is string => typeof v==="string" && /^[A-Za-z0-9_-]+$/.test(v);

function inlineImage(block:unknown):block is object {
  if (!record(block) || block.type!=="image" || Object.keys(block).length!==2) return false;
  const src=block.source;
  return record(src) && Object.keys(src).length===3 && src.type==="base64" &&
    isNativeReadImageData(src.media_type,src.data);
}

/** Recognize exact image objects in the trusted native Messages transcript.
 * Does not grant permission to execute Read, or exclude the rest of a result
 * from validation. A caller with a native receipt ledger may narrow the IDs.
 * Historical results don't depend on the tools advertised on this turn. */
export function admissibleClaudeReadImages(messages:unknown,allow?:(toolUseId:string,index:number)=>boolean):Set<object> {
  const approved=new Set<object>();
  if (!Array.isArray(messages)) return approved;
  const calls=new Set<string>(),results=new Set<string>(),ambiguous=new Set<string>();
  const pending=new Set<string>(),candidates=new Map<string,{content:unknown[];index:number}>();
  for(const [index,msg] of messages.entries()){
    if (!record(msg) || (msg.role!=="user" && msg.role!=="assistant")) { pending.clear(); continue; }
    if(msg.role==="assistant") pending.clear();
    if(!Array.isArray(msg.content)) continue;
    for(const block of msg.content){
      if(!record(block)) continue;
      if(msg.role==="assistant"){
        if(block.type!=="tool_use" && block.type!=="server_tool_use" && block.type!=="mcp_tool_use") continue;
        if(!callId(block.id)) continue;
        if(calls.has(block.id)) ambiguous.add(block.id);
        calls.add(block.id);
        if(block.type==="tool_use" && block.name==="Read" && record(block.input) &&
            typeof block.input.file_path==="string" && block.input.file_path.length &&
            (block.caller===undefined || (record(block.caller) && block.caller.type==="direct" && Object.keys(block.caller).length===1)))
          pending.add(block.id);
      } else if(block.type==="tool_result" && callId(block.tool_use_id)){
        const id=block.tool_use_id;
        if(results.has(id)) ambiguous.add(id);
        results.add(id);
        if(pending.delete(id) && (block.is_error===false || block.is_error===undefined) && Array.isArray(block.content))
          candidates.set(id,{content:block.content,index});
      }
    }
  }
  for(const [id,{content,index}] of candidates){
    if(ambiguous.has(id) || (allow && !allow(id,index))) continue;
    for(const block of content) if(inlineImage(block)) approved.add(block);
  }
  return approved;
}

/** Bind live results to the existing permission decision, not the screen,
 * provider or filename. A verified resumed native session already owns its
 * transcript; only its prefix before this turn's unique prompt is history. */
export function claudeReadImageTurn() {
  const granted = new Set<string>();
  let boundary:string|undefined;
  return {
    begin(packet:string,restored:boolean){ boundary=restored ? packet : undefined; },
    approve(id:string){ granted.add(id); },
    parts(messages:unknown){
      const before=boundary!==undefined && Array.isArray(messages) ? messages.findIndex(msg =>
        record(msg) && msg.role==="user" && (msg.content===boundary ||
          (Array.isArray(msg.content) && msg.content.some(b=>record(b) && b.type==="text" && b.text===boundary)))) : -1;
      return admissibleClaudeReadImages(messages,(id,index)=>granted.has(id)||index<before);
    },
  };
}
