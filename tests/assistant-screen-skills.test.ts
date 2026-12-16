import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { assistantScreenContextSchema, assistantScreenMetadata, publicAssistantScreens } from "../src/shared/assistant-screen";
import { assistantModelScreenFields } from "../src/shared/assistant-memory";
import { bundledSkillCatalogue, screenSkillDiscovery } from "../src/host/assistant/bundled-skill-reader";
import registry from "../resources/assistant/skills/registry.json";
import builtins from "../resources/assistant/bundled-skills.generated.json";

const main = {
 home:"home", overview:"project", project:"run", launch:"pipeline-launch", settings:"settings",
 "project-settings":"project-settings", processes:"processes", topics:"topics", terminal:"terminal", build:"build",
 "context-runs":"runs", "context-preparation":"workspace-preparation", demonstration:"demonstration", changes:"changes", commits:"commits",
};
const app = {workspace:"general", config:"config", terminal:"terminal", demonstrations:"demonstration", assistants:"assistants", profiles:"profiles"};
const project = {launch:"launch",config:"config",image:"image",specifications:"usages",history:"history",tools:"tools"};
const contexts = [
 ...Object.entries(main).map(([screen,id])=>({ctx:{screen},id})),
 ...Object.entries(app).map(([section,suffix])=>({ctx:{screen:"settings",section}, id:"settings-"+suffix})),
 ...Object.entries(project).map(([section,suffix])=>({ctx:{screen:"project-settings",section},id:"project-settings-"+suffix})),
 ...["connections","accounts","skills"].map(view=>({ctx:{screen:"settings",section:"assistants",view},id:"settings-assistants-"+view})),
];
const navigation = "goga-ui-project-navigation";
const expectedSkills = (screen:string, id:string) =>
 ["goga-ui-"+id, ...(["home","settings"].includes(screen) ? [] : [navigation])];
it("ships one page guide per screen plus the shared project navigation guide",()=>{
 const ids=contexts.map(row=>"goga-ui-"+row.id).sort();
 expect(new Set(ids).size).toBe(30);
 ids.push(navigation); ids.sort();
 expect(registry.skills.map(row=>row.id).filter(id=>id.startsWith("goga-ui-")).sort()).toEqual(ids);
 const articles=builtins.filter(row=>row.id.startsWith("goga-ui-"));
 expect(articles.map(row=>row.id).sort()).toEqual(ids);
 for(const {id,content} of articles) {
   expect(content).toBe(readFileSync(new URL("../resources/assistant/skills/"+id+"/SKILL.md",import.meta.url),"utf8"));
   expect(content).toContain("name: "+id+"\n");expect(content).toMatch(/[А-Яа-я]{3}/u);
 }
});
it.each(contexts)("resolves $id from navigation; Russian and English assign the same trusted skill",({ctx,id})=>{
 const context=assistantScreenContextSchema.parse(ctx);
 expect(assistantScreenMetadata(context)).toMatchObject({...ctx,relatedSkills:expectedSkills(ctx.screen,id)});
 for(const locale of ["en","ru"] as const) {
   const wire=assistantModelScreenFields({locale,screenContext:context});
   expect(wire.screenContext?.relatedSkills).toEqual(expectedSkills(ctx.screen,id));
   expect(JSON.stringify(wire).length).toBeLessThan(512);
 }
});
it.each([["processes","yaml"],["processes","schema"],["topics","board"],["topics","table"]])("keeps %s / %s on its page guide alongside shared navigation", (screen,view)=>{
 const context=assistantScreenContextSchema.parse({screen,view});
 expect(assistantScreenMetadata(context)).toMatchObject({screen,view,relatedSkills:["goga-ui-"+screen,navigation]});
});
it.each(["pipelines","workflows","profiles"])("sends historical project settings link %s to Processes help",section=>{
 const ctx=assistantScreenContextSchema.parse({screen:"project-settings",section});
 expect(assistantScreenMetadata(ctx).relatedSkills).toEqual(["goga-ui-processes",navigation]);
});
it.each([
 {screen:"home",view:"yaml"}, {screen:"settings",section:"assistants",view:"../../profile"},
 {screen:"settings",section:"config",view:"skills"}, {screen:"topics",view:"yaml"},
 {screen:"project",relatedSkills:["user-skill"]}, {screen:"processes",view:"secret-file.yml"},
])("does not accept arbitrary navigation or renderer-supplied skills (%j)",ctx=>{
 expect(assistantScreenContextSchema.safeParse(ctx).success).toBe(false);
});

it("navigation and in-message metadata never carry handbook text, workspace values, or the catalogue",()=>{
 for(const {ctx} of contexts) {
   const parsed=assistantScreenContextSchema.parse(ctx);
   const shown=assistantScreenMetadata(parsed);
   expect(Object.keys(shown).every(k=>["screen","section","view","relatedSkills"].includes(k))).toBe(true);
   for(const meta of [shown, assistantModelScreenFields({screenContext:parsed,locale:"en"})]) {
     const s=JSON.stringify(meta);
     expect(s).not.toContain("SKILL.md");
     expect(s).not.toMatch(/---|description|instructions|sha256|\.goga\//i);
     expect(s.match(/goga-ui-/g)).toHaveLength(["home","settings"].includes(ctx.screen) ? 1 : 2);
   }
 }
});

it("all actual navigation entries, including modes and historical aliases, reference shipped content",()=>{
  const ids=publicAssistantScreens.map(ctx=>assistantScreenMetadata(ctx).relatedSkills);
  expect(ids.every(group=>group.length===1 || (group.length===2 && group[1]===navigation))).toBe(true);
  const registered=registry.skills.map(s=>s.id).filter(id=>id.startsWith("goga-ui-")).sort();
  expect([...new Set(ids.flat())].sort()).toEqual(registered);
});

it("distinguishes the topic selector from the Topics board before a guide is loaded",()=>{
 const hint=registry.skills.find(entry=>entry.id===navigation)?.when;
 expect(hint).toMatch(/topic selector/i);
 expect(hint).toMatch(/shared project header/i);
 for(const routing of [screenSkillDiscovery,bundledSkillCatalogue(false),bundledSkillCatalogue(true)]) {
   expect(routing).toContain(hint);
   expect(routing).toContain(navigation);
 }
 expect(assistantScreenMetadata({screen:"overview"}).relatedSkills).toEqual(["goga-ui-project",navigation]);
 expect(assistantScreenMetadata({screen:"topics",view:"board"}).relatedSkills).toEqual(["goga-ui-topics",navigation]);
 expect(assistantScreenMetadata({screen:"home"}).relatedSkills).toEqual(["goga-ui-home"]);
});
