import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const root=new URL("../../",import.meta.url);
const read=p=>readFileSync(new URL(p,root),"utf8");
const expected=JSON.parse(read("scripts/tests/fixtures/screen-help-controls.json"));
const registry=JSON.parse(read("resources/assistant/skills/registry.json"));
const front=/^---\nname: (goga-ui-[a-z-]+)\ndescription: [^\n]+\n---\n/;
const token="[a-z][a-zA-Z0-9_-]*(?:\\.[a-zA-Z0-9_-]+)*";
const prefix=new RegExp("^("+token+"(?:\\s*(?:,|/)\\s*"+token+")*)(?=$|[\\s:])");
function controls(body) {
  const ids=[];
  for (const line of body.split("\n")) {
    let first;
    if(line.includes("|")) first=line.trim().replace(/^\|/,"").split("|")[0].trim().replaceAll("`","");
    else if(/^- \*\*[a-z]|^`[a-z][a-zA-Z0-9.-]+` ·/.test(line))
      first=line.replace(/^- /,"").replaceAll("**","").replaceAll("`","");
    const pair=first?.match(prefix);
    if(!pair)continue;
    for(const group of pair[1].split(/\s*,\s*/)){
      const [head,...tails]=group.split(/\s*\/\s*/);
      ids.push(head);
      const scope=head.includes(".")?head.slice(0,head.lastIndexOf(".")+1):"";
      for(const tail of tails) ids.push(tail.includes(".")?tail:scope+tail);
    }
  }
  return ids;
}
test("every reviewed control and referenced screen still has a corresponding entry in installed help",()=>{
  assert.deepEqual(Object.keys(expected).sort(),registry.skills.map(s=>s.id).filter(x=>x.startsWith("goga-ui-")).sort());
  for (const [id,keys] of Object.entries(expected)) {
    const source=read("resources/assistant/skills/"+id+"/SKILL.md");
    assert.equal(source.match(front)?.[1],id);
    const body=source.replace(front,"");
    assert.deepEqual(controls(body),keys,id);
    assert.equal(new Set(keys).size,keys.length,id);
    for (const link of body.matchAll(/\bgoga-ui-[a-z][a-z-]*/g)) assert.ok(Object.hasOwn(expected,link[0]),link[0]);
  }
});
