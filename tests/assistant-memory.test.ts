import {expect,it} from "vitest";
import {assistantConversationOriginals} from "../src/shared/assistant-memory";

it("keeps accepted mid-turn user messages in order without reattaching their evidence on recovery",()=>{
  const question = {intent:"screen.help",question:"next",attachments:[]};
  const rows=assistantConversationOriginals([
    {role:"user",text:"original",intent:"screen.help",followUps:[{id:"first",text:"new instruction",
      attachments:[{kind:"fragment",title:"evidence",text:"not to replay"}]}]},
    {role:"assistant",text:"done",intent:"screen.help"}
  ],question,{});
  expect(rows.map(r=>[r.role,r.text])).toEqual([["user","original"],["user","new instruction"],["assistant","done"]]);
  expect(JSON.stringify(rows)).not.toContain("not to replay");
});
