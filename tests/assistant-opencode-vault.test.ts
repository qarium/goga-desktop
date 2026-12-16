import { expect, it } from "vitest";
import { createCipheriv, randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  copyFile,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  createOpenCodeVault,
  openCodeStorageKey,
  maxNativeProfileBytes,
} from "../src/host/assistant/opencode-vault";
import { createNativeOpenCodeReplies, type OpenCodeSnapshotStore } from "../src/host/assistant/opencode-native-replies";

type Snapshot = Parameters<OpenCodeSnapshotStore["save"]>[1];
const key = openCodeStorageKey("owner", "principal", "connection");
const sid = "ses_native";
const question = "private transcript canary";
const profile = Buffer.concat([
  Buffer.from("native profile canary"),
  randomBytes(24),
]);
const crypto = {
  seal: (plain: string) =>
    Buffer.from("mock-keychain:" + plain).toString("base64"),
  open: (sealed: string) => {
    const value = Buffer.from(sealed, "base64").toString();
    if (!value.startsWith("mock-keychain:"))
      throw Error("keychain unavailable");
    return value.slice("mock-keychain:".length);
  },
};
const first: Snapshot = {
  version: 1,
  generation: 0,
  sessionId: sid,
  interrupted: true,
  messages: [{ role: "user", text: question }],
};
const done: Snapshot = {
  ...first,
  interrupted: false,
  messages: [...first.messages, { role: "assistant", text: "native answer" }],
};
function blank(generation: number): Snapshot {
  return { version: 1, generation, interrupted: false, messages: [] };
}
async function home<T>(test: (home: string, entry: string) => Promise<T>) {
  const temp = await realpath(await mkdtemp("/private/tmp/goga-oc-vault-"));
  const entry = path.join(
    temp,
    ".goga",
    "desktop",
    "assistant-opencode-vault-" + key + ".json",
  );
  try {
    return await test(temp, entry);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
async function checkpoint(vault: ReturnType<typeof createOpenCodeVault>) {
  await vault.save(key, first);
  const lease = await vault.nativeCheckpoint(key, sid);
  await vault.stageNativeProfile(key, sid, lease, profile);
  return lease;
}

it("seals and reopens a worker-sized session, including the exact tools and final answer, before the next turn", async () => home(async (root, file) => {
  const vault=createOpenCodeVault(root,crypto);
  const flight={sessionId:sid,generation:0,messageCount:1};
  const toolActivity=[{id:1,name:"patch" as const,state:"completed" as const},{id:2,name:"shell" as const,state:"completed" as const}];
  const ending={role:"assistant" as const,text:"Changes verified",toolActivity,
    openCodeOutcome:{execution:"succeeded" as const,history:"saved" as const}};
  const image=path.join(root,"worker.db");
  const fixture=new DatabaseSync(image);
  try {
    fixture.exec("CREATE TABLE response(text TEXT, tool_results BLOB)");
    fixture.prepare("INSERT INTO response VALUES (?,zeroblob(?))").run(ending.text,10*1024*1024);
  } finally { fixture.close(); }
  const bytes=await readFile(image);
  await vault.save(key, first);
  await vault.recordToolEvidence(key,flight,toolActivity);
  await vault.recordExecutionEvidence(key,flight,{execution:"succeeded",text:ending.text});
  await vault.stageNativeProfile(key,sid,await vault.nativeCheckpoint(key,sid),bytes);
  const saved={...first,interrupted:false,messages:[...first.messages,ending]};
  await vault.save(key,saved);
  // The encrypted JSON envelope itself exceeds the ordinary settings-file limit.
  expect((await stat(file)).size).toBeGreaterThan(16*1024*1024);
  const cold=createOpenCodeVault(root,crypto);
  expect(await cold.load(key)).toEqual(saved);
  const restored=await cold.loadNativeProfile(key,sid);
  expect(restored.equals(bytes)).toBe(true);
  const resumed=path.join(root,"resumed.db");
  await writeFile(resumed,restored);
  const database=new DatabaseSync(resumed,{readOnly:true});
  try {
    expect(database.prepare("SELECT text FROM response").get()?.text).toBe(ending.text);
  } finally { database.close(); }
  await cold.save(key,{...saved,interrupted:true,messages:[...saved.messages,{role:"user",text:"Continue"}]});
  await expect(cold.nativeCheckpoint(key,sid)).resolves.toEqual(expect.any(String));
}));

it.each(["succeeded","failed","interrupted"] as const)("recovers the exact SDK execution fact (%s) and visible text without promoting a staged checkpoint", async execution =>
  home(async (root, file) => {
    const vault=createOpenCodeVault(root,crypto);
    await checkpoint(vault);
    const flight={sessionId:sid,generation:0,messageCount:first.messages.length};
    await vault.recordToolEvidence(key,flight,[{id:1,name:"shell",state:"completed"}]);
    const report="final answer from this execution";
    await vault.recordExecutionEvidence(key,flight,{execution,text:report});
    await expect(vault.recordExecutionEvidence(key,{...flight,generation:1},{execution,text:report})).rejects.toThrow();
    await expect(vault.recordExecutionEvidence(key,flight,{execution,text:"different text"})).rejects.toThrow();
    expect(await readFile(file,"utf8")).not.toContain(report);
    const cold=createOpenCodeVault(root,crypto);
    const result=await cold.recoverInterrupted(key,flight,{role:"assistant",text:"interrupted",nativeInterruption:"interrupted"});
    expect(result.messages.at(-1)).toMatchObject({text:report,openCodeOutcome:{execution,history:"notSaved"},
      toolActivity:[{id:1,name:"shell",state:"completed"}]});
    expect(result.sessionId).toBeUndefined();
    await expect(cold.loadNativeProfile(key,sid)).rejects.toThrow();
    expect(await createOpenCodeVault(root,crypto).load(key)).toEqual(result);
  }),
);

it("commits the latest journal evidence, even when the visible projection still has an unknown result",()=>home(async root=>{
  const vault=createOpenCodeVault(root,crypto), flight={sessionId:sid,generation:0,messageCount:1};
  await checkpoint(vault);
  const unknown={id:1,name:"shell",state:"unknown"} as const;
  const terminal={...unknown,state:"failed",receipt:'{"operation":"shell","exitCode":7}'} as const;
  const missing={id:2,name:"patch",state:"unknown"} as const;
  await vault.recordToolEvidence(key,flight,[unknown,missing]);
  await vault.recordToolEvidence(key,flight,[terminal]);
  await vault.recordToolEvidence(key,flight,[terminal]); // duplicate terminal
  await vault.recordToolEvidence(key,flight,[unknown]); // delayed, weaker observation
  await expect(vault.save(key,done)).rejects.toThrow(); // No native outcome or parked question yet.
  await vault.recordExecutionEvidence(key,flight,{execution:"succeeded",text:"done"});
  const ending={role:"assistant" as const,text:"done",openCodeOutcome:{execution:"succeeded" as const,history:"saved" as const}};
  await expect(vault.save(key,{...done,messages:[...first.messages,{...ending,toolActivity:[{...terminal,state:"completed"}]}]})).rejects.toThrow();
  await vault.save(key,{...done,messages:[...first.messages,{...ending,toolActivity:[unknown]}]});
  const cold=createOpenCodeVault(root,crypto);
  const snapshot=await cold.load(key);
  expect(snapshot?.messages.at(-1)).toEqual({...ending,toolActivity:[terminal,missing]});
  expect(await cold.loadNativeProfile(key,sid)).toEqual(profile);
  await cold.save(key,snapshot!);
  expect(await createOpenCodeVault(root,crypto).load(key)).toEqual(snapshot);
}));

it("does not promote a checkpoint as succeeded in contradiction to the SDK receipt",async()=>home(async root=>{
  const vault=createOpenCodeVault(root,crypto), flight={sessionId:sid,generation:0,messageCount:1};
  await checkpoint(vault);
  await vault.recordExecutionEvidence(key,flight,{execution:"failed",text:"reported"});
  const last=done.messages.at(-1)!;
  await expect(vault.save(key,{...done,messages:[...first.messages,{...last,
    openCodeOutcome:{execution:"succeeded",history:"saved"}}]})).rejects.toThrow();
}));

it.each(["before-receipt","during-checkpoint","after-atomic-save"] as const)(
  "preserves the measured result across Stop and reopen: %s",async at=>home(async root=>{
    const vault=createOpenCodeVault(root,crypto);
    let signalPaused!:()=>void, release!:()=>void, didCancel!:()=>void, calls=0;
    const paused=new Promise<void>(resolve=>{signalPaused=resolve;});
    const pause=new Promise<void>(resolve=>{release=resolve;});
    const cancelled=new Promise<void>(resolve=>{didCancel=resolve;});
    const waitForStop=async()=>{signalPaused();await pause;};
    const app=createNativeOpenCodeReplies({
      store:{...vault,async save(k,view){
        await vault.save(k,view);
        if(at==="after-atomic-save" && view.messages.at(-1)?.openCodeOutcome?.history==="saved") await waitForStop();
      }},
      authorize:async()=>({owner:"owner",principal:"principal",revalidate:async()=>{}}),
      start:async()=>({ session:{sessionId:sid,cancel:async()=>{didCancel();},prompt:async(_prompt,cb)=>{
        calls++; cb?.textSnapshot?.(sid,"visible text");
        if(at==="before-receipt") await waitForStop();
        cb?.executionOutcome?.("succeeded");
        return {stopReason:"end_turn"};
      }}, qualifyPermission:async()=>undefined,close:async()=>{},
      async checkpoint(k,signal){
        const phase=await vault.nativeCheckpoint(k,sid);
        await vault.stageNativeProfile(k,sid,phase,profile);
        if(at==="during-checkpoint") await waitForStop();
        signal.throwIfAborted();
      }}),
      forget:async()=>{},
    });
    try {
      const chat=await app.open("project","connection");
      const sent=app.send(chat.handle,chat.generation,{question:"fixture",intent:"overview",attachments:[]},"ticket");
      await paused;
      const stop=app.cancel(chat.handle,chat.generation,"ticket");
      await cancelled; release();
      const [result]=await Promise.all([sent,stop]);
      const reopened=createOpenCodeVault(root,crypto);
      const cold=await reopened.load(key);
      expect(cold?.messages).toEqual(result.messages);
      if(at==="before-receipt"){
        expect(cold?.messages.at(-1)?.nativeInterruption).toBe("stopped");
        expect(cold?.messages.at(-1)?.openCodeOutcome).toBeUndefined();
      }else{
        expect(cold?.messages.at(-1)).toMatchObject({text:"visible text",openCodeOutcome:{
          execution:"succeeded",history:at==="after-atomic-save"?"saved":"notSaved"}});
        expect(cold?.messages.at(-1)?.nativeInterruption).not.toBe("stopped");
      }
      if(at==="after-atomic-save") expect(await reopened.loadNativeProfile(key,sid)).toEqual(profile);
      else await expect(reopened.loadNativeProfile(key,sid)).rejects.toThrow();
      expect(calls).toBe(1);
    } finally {release();await app.dispose();}
  }),
);

it.each([false,true])("preserves only measured transport facts on reconnect (new receipt: %s)", async hasDetails =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await vault.save(key, first);
    const old = {kind:"streamConnectionLost",round:1,status:200} as const;
    const flight = {sessionId:sid,generation:0,messageCount:1};
    const result = (issue: typeof old & {attempts?:number;streamForwarded?:boolean}) => ({
      role:"assistant",text:"",nativeInterruption:"disconnected",nativeIssue:issue,
    } as const);
    await expect(vault.recoverInterrupted(key,flight,result({...old,attempts:2}))).rejects.toThrow();
    const issue = hasDetails ? {...old,attempts:2,streamForwarded:false} : old;
    await vault.recoverInterrupted(key,flight,result(issue));
    expect((await createOpenCodeVault(root,crypto).load(key))?.messages.at(-1)?.nativeIssue).toEqual(issue);
  }),
);

it("persists a skill load by ID and state but does not admit a result or arbitrary input", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await checkpoint(vault);
    const row = { id:1, name:"skill", argument:"goga-pipeline-yaml", state:"completed" } as const;
    const result = (activity: typeof row | (Omit<typeof row, "argument"> & {argument:string;receipt?:string})): Snapshot =>
      ({ ...done, messages:[...first.messages,{role:"assistant",text:"Done",toolActivity:[activity]}] });
    await expect(vault.save(key,result({...row,receipt:"SKILL.md instructions"}))).rejects.toThrow();
    await expect(vault.save(key,result({...row,argument:"instructions go here"}))).rejects.toThrow();
    await vault.save(key,result(row));
    expect((await createOpenCodeVault(root,crypto).load(key))?.messages.at(-1)?.toolActivity).toEqual([row]);
  }),
);

it("persists safe read and search arguments without storing output or private paths", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await checkpoint(vault);
    type Row = NonNullable<Snapshot["messages"][number]["toolActivity"]>[number];
    const read = {id:1,name:"read",state:"completed",argument:"src/index.ts"} as const;
    const grep = {id:2,name:"grep",state:"failed",argument:"NOPASSWD: /usr/bin/true"} as const;
    const result = (...toolActivity: Row[]): Snapshot =>
      ({...done,messages:[...first.messages,{role:"assistant",text:"Done",toolActivity}]});
    await expect(vault.save(key,result({...read,argument:"/private/fixture/source.txt"}))).rejects.toThrow();
    await expect(vault.save(key,result({...read,receipt:"file body"}))).rejects.toThrow();
    await vault.save(key,result(read,grep));
    expect((await createOpenCodeVault(root,crypto).load(key))?.messages.at(-1)?.toolActivity).toEqual([read,grep]);
  }),
);

it("encrypts sealed view and opaque native profile under one 0600 atomic owner record", async () =>
  home(async (root, file) => {
    const vault = createOpenCodeVault(root, crypto);
    expect(await vault.load(key)).toBeUndefined();
    await checkpoint(vault);
    await vault.save(key, done);
    const again = createOpenCodeVault(root, crypto);
    expect(await again.load(key)).toEqual(done);
    expect(await again.loadNativeProfile(key, sid)).toEqual(profile);
    const transcript = await readFile(file, "utf8");
    expect(transcript).not.toContain(question);
    expect(transcript).not.toContain("native profile canary");
    expect(transcript).not.toContain(profile.toString("base64"));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  }));

it("cannot complete a turn without its exact durable native profile phase", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await expect(vault.save(key, done)).rejects.toThrow();
    await vault.save(key, first);
    const lease = await vault.nativeCheckpoint(key, sid);
    await expect(vault.save(key, done)).rejects.toThrow();
    await expect(
      vault.stageNativeProfile(key, sid, "foreign", profile),
    ).rejects.toThrow();
    await vault.stageNativeProfile(key, sid, lease, profile);
    const crash = createOpenCodeVault(root, crypto);
    expect(await crash.load(key)).toEqual(first);
    await expect(crash.loadNativeProfile(key, sid)).rejects.toThrow();
    await expect(crash.save(key, done)).rejects.toThrow();
    await vault.save(key, done);
    const continued = createOpenCodeVault(root, crypto);
    expect(await continued.loadNativeProfile(key, sid)).toEqual(profile);

    const next = {
      ...done,
      interrupted: true,
      messages: [...done.messages, { role: "user" as const, text: "next" }],
    };
    await continued.save(key, next);
    expect(await continued.nativeCheckpoint(key, sid)).not.toBe(lease);
    await expect(
      continued.stageNativeProfile(key, sid, lease, profile),
    ).rejects.toThrow();
  }));

it("cold recovery retains the previous SQLite and observed evidence but never promotes a partial staged image", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await checkpoint(vault);
    await vault.save(key, done);
    const retryFlight = {
      ...done,
      interrupted: true,
      messages: [...done.messages, { role: "user" as const, text: "drops" }],
    };
    await vault.save(key, retryFlight);
    const expected = {
      sessionId: sid,
      generation: 0,
      messageCount: retryFlight.messages.length,
    };
    await vault.recordToolEvidence(key, expected, [
      {
        id: 1,
        name: "shell",
        state: "completed",
        receipt: '{"operation":"shell","exitCode":7}',
      },
      { id: 2, name: "patch", state: "unknown" },
    ]);
    const phase = await vault.nativeCheckpoint(key, sid);
    const replacement = Buffer.from("must not replace original after restart");
    await vault.stageNativeProfile(key, sid, phase, replacement);
    const cold = createOpenCodeVault(root, crypto);
    const result = await cold.recoverInterrupted(key, expected, {
      role: "assistant",
      text: "interrupted",
      nativeInterruption: "interrupted",
    });
    expect(result.messages.at(-1)).toMatchObject({
      nativeInterruption: "interrupted",
      toolActivity: [
        { id: 1, state: "completed" },
        { id: 2, state: "unknown" },
      ],
    });
    expect(await cold.loadNativeProfile(key, sid)).toEqual(profile);
    await expect(
      cold.stageNativeProfile(key, sid, phase, replacement),
    ).rejects.toThrow();
    await expect(
      cold.recoverInterrupted(key, expected, {
        role: "assistant",
        text: "again",
        nativeInterruption: "interrupted",
      }),
    ).rejects.toThrow();
  }));

it("tombstones the native profile before clearing its view, without allowing a crash to revive it", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await checkpoint(vault);
    await vault.save(key, done);
    await expect(vault.save(key, blank(1))).rejects.toThrow();
    await vault.forgetNativeProfile(key, sid);
    await vault.forgetNativeProfile(key, sid);
    const crash = createOpenCodeVault(root, crypto);
    expect((await crash.load(key))?.interrupted).toBe(true);
    await expect(crash.loadNativeProfile(key, sid)).rejects.toThrow();
    await expect(crash.save(key, done)).rejects.toThrow();
    await crash.save(key, blank(1));
    expect(await crash.load(key)).toEqual(blank(1));
    await expect(crash.loadNativeProfile(key, sid)).rejects.toThrow();
  }));

const reset = { token: "184d3dc1-5cbb-426c-9740-146bf16a69cc", expiresAt: 5_000 };
const oldComposer = { question: "old composer", intent: "workspace", attachments: [] };
const recentComposer = { ...oldComposer, question: "draft typed during Undo" };

it("atomically reserves a new generation and can undo on reload without resuming during the reservation", async () =>
  home(async (root, file) => {
    const vault = createOpenCodeVault(root, crypto);
    const phase = await checkpoint(vault);
    const earlier = { ...done, composer: oldComposer };
    await vault.save(key, earlier);
    const pending = { ...earlier, generation: 1, reset };
    await vault.save(key, pending);
    expect(await readFile(file, "utf8")).not.toContain(reset.token);

    const cold = createOpenCodeVault(root, crypto);
    expect(await cold.load(key)).toEqual(pending);
    await expect(cold.loadNativeProfile(key, sid)).rejects.toThrow();
    await expect(cold.forgetNativeProfile(key, sid)).rejects.toThrow();
    await expect(cold.nativeCheckpoint(key, sid)).rejects.toThrow();
    await expect(cold.stageNativeProfile(key, sid, phase, profile)).rejects.toThrow();
    await expect(cold.recordToolEvidence(key, { sessionId: sid, generation: 0, messageCount: 1 }, []))
      .rejects.toThrow();
    await expect(cold.save(key, earlier)).rejects.toThrow();

    const edited = { ...pending, reset: { ...reset, nextComposer: recentComposer } };
    await cold.save(key, edited);
    const restored = { ...earlier, generation: 1, composer: recentComposer };
    await cold.save(key, restored);
    expect(await cold.load(key)).toEqual(restored);
    expect(await cold.loadNativeProfile(key, sid)).toEqual(profile);
  }));

it("clears projections and the old SQLite atomically at the published generation, retaining only a new draft", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await checkpoint(vault);
    await vault.save(key, { ...done, composer: oldComposer });
    const pending = { ...done, composer: oldComposer, generation: 1, reset };
    await vault.save(key, pending);
    await vault.save(key, { ...pending, reset: { ...reset, nextComposer: recentComposer } });
    const cold = createOpenCodeVault(root, crypto);
    const cleared = { ...blank(1), composer: recentComposer };
    await cold.save(key, cleared); // No tombstone or separate delete operation.
    expect(await cold.load(key)).toEqual(cleared);
    await expect(cold.loadNativeProfile(key, sid)).rejects.toThrow();
    await expect(cold.save(key, { ...done, generation: 1 })).rejects.toThrow();

    const freshId = "fresh_session";
    const fresh = { ...first, generation: 1, sessionId: freshId, composer: recentComposer };
    await cold.save(key, fresh);
    const phase = await cold.nativeCheckpoint(key, freshId);
    const bytes = Buffer.from("new native state");
    await cold.stageNativeProfile(key, freshId, phase, bytes);
    await cold.save(key, { ...fresh, messages: done.messages, interrupted: false });
    expect(await cold.loadNativeProfile(key, freshId)).toEqual(bytes);
    await expect(cold.loadNativeProfile(key, sid)).rejects.toThrow();
  }));

it("reserves only a settled nonempty transcript and rejects cross-generation or altered pending history", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await expect(vault.save(key, { ...blank(1), reset })).rejects.toThrow();
    const intent = { id: "e84df93c-64e3-4110-9968-c51843dec1f1", selectedFile: ".goga/pipelines/fixture.yml" };
    const prepared = { ...blank(0), prepared: intent, messages: first.messages };
    await vault.save(key, prepared);
    await expect(vault.save(key, { ...prepared, generation: 1, reset })).rejects.toThrow();

    const failed: Snapshot = {
      ...prepared, prepared: { ...intent, failed: true },
      messages: [...prepared.messages, { role: "assistant", text: "auth failed", nativeFailure: "refresh" }],
    };
    await vault.save(key, failed);
    const pending = { ...failed, generation: 1, reset };
    await expect(vault.save(key, { ...pending, generation: 2 })).rejects.toThrow();
    await expect(vault.save(key, { ...pending, reset: { ...reset, nextComposer: recentComposer } })).rejects.toThrow();
    await expect(vault.save(key, { ...pending, reset: { ...reset, expiresAt: 1.5 } })).rejects.toThrow();
    await vault.save(key, pending);

    await expect(vault.save(key, { ...pending, reset: { ...reset, expiresAt: 6_000 } })).rejects.toThrow();
    await expect(vault.save(key, { ...pending, messages: [{ role: "user", text: "replaced" }] })).rejects.toThrow();
    await expect(vault.save(key, { ...pending, composer: oldComposer })).rejects.toThrow();
    await expect(vault.save(key, { ...blank(1), composer: oldComposer })).rejects.toThrow();
    expect(await vault.load(key)).toEqual(pending);

    await vault.save(key, { ...failed, generation: 1 });
    expect(await vault.load(key)).toEqual({ ...failed, generation: 1 });
  }));

it("preserves the saved composer on clear when there is no newly typed replacement", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await checkpoint(vault);
    await vault.save(key, { ...done, composer: oldComposer });
    await vault.save(key, { ...done, composer: oldComposer, generation: 1, reset });
    const cleared = { ...blank(1), composer: oldComposer };
    await expect(vault.save(key, blank(1))).rejects.toThrow();
    await vault.save(key, cleared);
    expect(await createOpenCodeVault(root, crypto).load(key)).toEqual(cleared);
    await expect(vault.loadNativeProfile(key, sid)).rejects.toThrow();
  }));

it("cannot reserve a reset while a native flight owns the durable journal", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    const phase = await checkpoint(vault);
    await expect(vault.save(key, { ...first, generation: 1, reset })).rejects.toThrow();
    await expect(vault.resetHistory(key, 0)).rejects.toThrow();
    await expect(vault.resetHistory(key, 0, reset)).rejects.toThrow();
    expect(await vault.nativeCheckpoint(key, sid)).toBe(phase);
    await vault.save(key, done);
    expect(await vault.loadNativeProfile(key, sid)).toEqual(profile);
  }));

it("fails closed for wrong owner/account, tampering, oversize blobs and unavailable Keychain", async () =>
  home(async (root, file) => {
    const vault = createOpenCodeVault(root, crypto);
    await vault.save(key, first);
    const lease = await vault.nativeCheckpoint(key, sid);
    await expect(
      vault.stageNativeProfile(
        key,
        sid,
        lease,
        Buffer.alloc(maxNativeProfileBytes + 1),
      ),
    ).rejects.toThrow();
    await expect(vault.load("../other")).rejects.toThrow();
    await checkpointInstead(vault, lease);
    const other = openCodeStorageKey(
      "owner",
      "different principal",
      "connection",
    );
    const target = file.replace(key, other);
    await copyFile(file, target);
    await expect(
      createOpenCodeVault(root, crypto).load(other),
    ).rejects.toThrow();
    const raw = JSON.parse(await readFile(file, "utf8"));
    raw.tag = randomBytes(16).toString("base64");
    await writeFile(file, JSON.stringify(raw), { mode: 0o600 });
    await expect(createOpenCodeVault(root, crypto).load(key)).rejects.toThrow();
    const failed = createOpenCodeVault(root, {
      seal() {
        throw Error("vault locked");
      },
      open: crypto.open,
    });
    const third = openCodeStorageKey("third", "principal", "connection");
    await expect(failed.save(third, blank(0))).rejects.toThrow();
    await expect(stat(file.replace(key, third))).rejects.toMatchObject({
      code: "ENOENT",
    });

    async function checkpointInstead(
      vault: ReturnType<typeof createOpenCodeVault>,
      lease: string,
    ) {
      await vault.stageNativeProfile(key, sid, lease, profile);
      await vault.save(key, done);
    }
  }));

const prepareId = "54b4a3f0-fe9e-435e-a94b-89efd3afe6c3";
const retryId = "c1addfaa-be9f-489c-993e-22f497ee91f8";
const preparedFirst: Snapshot = {
  ...blank(0),
  prepared: { id: prepareId, selectedFile: ".goga/pipelines/check.yml" },
  messages: [{ role: "user", text: "one durable request" }],
};
const refreshFailed: Snapshot = {
  ...preparedFirst,
  prepared: { ...preparedFirst.prepared!, failed: true },
  messages: [
    ...preparedFirst.messages,
    { role: "assistant", text: "safe failure", nativeFailure: "refresh" },
  ],
};

it("persists a pre-dispatch failure without an engine session; Retry binds the same user row and selected file", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await vault.save(key, preparedFirst);
    expect(await vault.load(key)).toEqual(preparedFirst);
    await expect(vault.nativeCheckpoint(key, sid)).rejects.toThrow();
    await vault.save(key, refreshFailed);
    const cold = createOpenCodeVault(root, crypto);
    expect(await cold.load(key)).toEqual(refreshFailed);
    const retry = {
      ...preparedFirst,
      prepared: { ...preparedFirst.prepared!, id: retryId },
    };
    await expect(cold.save(key, preparedFirst)).rejects.toThrow(); // Same/consumed ID.
    await expect(
      cold.save(key, {
        ...retry,
        prepared: { ...retry.prepared, selectedFile: "another.yml" },
      }),
    ).rejects.toThrow();
    await expect(
      cold.save(key, {
        ...retry,
        messages: [{ role: "user", text: "changed request" }],
      }),
    ).rejects.toThrow();
    await cold.save(key, retry);
    await expect(cold.save(key, refreshFailed)).rejects.toThrow(); // Stale failure.
    const { prepared: _, ...prefix } = retry;
    const armed = { ...prefix, sessionId: sid, interrupted: true };
    await expect(
      cold.save(key, {
        ...armed,
        messages: [...armed.messages, { role: "user", text: "duplicate" }],
      }),
    ).rejects.toThrow();
    await cold.save(key, armed);
    expect(await cold.load(key)).toEqual(armed);
    await expect(cold.save(key, retry)).rejects.toThrow();
    expect(await cold.nativeCheckpoint(key, sid)).toMatch(/^[0-9a-f-]+$/);
  }));

it("authenticates the exact prepared screen source across a failed attempt and cold Retry", async () =>
  home(async (root) => {
    const nativeSource = { kind: "pipeline-file", path: ".goga/pipelines/check.yml" } as const;
    const prepared = { ...preparedFirst, prepared: { id: prepareId, nativeSource } };
    const failed = { ...refreshFailed, prepared: { ...prepared.prepared, failed: true as const } };
    const vault = createOpenCodeVault(root, crypto);
    await vault.save(key, prepared);
    await expect(vault.save(key, {
      ...failed, prepared: { id: prepareId, failed: true, nativeSource: { kind: "pipeline-catalog" } },
    })).rejects.toThrow();
    await vault.save(key, failed);
    const cold = createOpenCodeVault(root, crypto);
    expect(await cold.load(key)).toEqual(failed);
    await expect(cold.save(key, {
      ...prepared, prepared: { id: retryId, nativeSource: { kind: "pipeline-file", path: ".goga/pipelines/other.yml" } },
    })).rejects.toThrow();
    const retry = { ...prepared, prepared: { ...prepared.prepared, id: retryId } };
    await cold.save(key, retry);
    expect(await cold.load(key)).toEqual(retry);
  }));

it("seals the exact native context collection across startup failure and cold Retry", async () =>
  home(async (root, entry) => {
    const nativeContext = [
      { kind:"workspace-file", path:"guide.md" },
      { kind:"fragment", title:"guide.md:2", text:"explicit fixture fragment" },
    ] as const;
    const prepared = { ...preparedFirst, prepared:{ id:prepareId,nativeContext } };
    const failed = { ...refreshFailed, prepared:{ ...prepared.prepared, failed:true as const } };
    const vault = createOpenCodeVault(root, crypto);
    await vault.save(key, prepared);
    await expect(vault.save(key, {
      ...failed, prepared:{ ...failed.prepared, nativeContext:[...nativeContext].reverse() },
    })).rejects.toThrow();
    await vault.save(key, failed);
    expect(await readFile(entry, "utf8")).not.toContain(nativeContext[1].text);
    const cold = createOpenCodeVault(root, crypto);
    expect(await cold.load(key)).toEqual(failed);
    await expect(cold.save(key, {
      ...prepared, prepared:{ id:retryId,nativeContext:[nativeContext[0]] },
    })).rejects.toThrow();
    const retry = { ...prepared, prepared:{ ...prepared.prepared,id:retryId } };
    await cold.save(key, retry);
    expect(await cold.load(key)).toEqual(retry);
  }));

it("records exact startup-failed badges without granting replay or permitting a substituted badge", async () =>
  home(async (root, entry) => {
    const nativeContext = [{kind:"fragment",title:"Notes",text:"encrypted failed send fixture"}] as const;
    const reserved = { ...preparedFirst, prepared: { id: prepareId, nativeContext } };
    const user = { ...reserved.messages[0], sentContext: nativeContext };
    const marker = {role:"assistant",text:"Startup failed",nativeFailure:"startup"} as const;
    const failed = { ...reserved, prepared: { ...reserved.prepared, failed: true as const }, messages:[user, marker] };
    const vault = createOpenCodeVault(root, crypto);
    await vault.save(key, reserved);
    await expect(vault.save(key, {
      ...failed,
      messages: [{...user, sentContext:[{kind:"workspace-file",path:"elsewhere.md"}]}, marker],
    })).rejects.toThrow();
    await vault.save(key, failed);
    expect(await readFile(entry, "utf8")).not.toContain(nativeContext[0].text);

    const cold = createOpenCodeVault(root, crypto);
    expect((await cold.load(key))?.messages[0]).toEqual(user);
    // A new submission keeps the former user's snapshot, but its own context
    // comes only from a separate prepared record.
    await cold.save(key, {
      ...failed,
      messages:[...failed.messages, {role:"user",text:"Another request"}],
      prepared: {id:retryId},
    });
    expect((await cold.load(key))?.messages).toEqual([...failed.messages, {role:"user",text:"Another request"}]);
  }));

it("retains only the admitted send context in the encrypted user row, without allowing later edits", async () =>
  home(async (root, entry) => {
    const nativeContext = [
      {kind:"workspace-file",path:"guide.md"},
      {kind:"fragment",title:"Note",text:"immutable fixture fragment"},
    ] as const;
    const reserved = { ...preparedFirst, prepared: { id: prepareId, nativeContext } };
    const user = { ...reserved.messages[0], sentContext: nativeContext };
    const dispatched = { ...first, messages: [user] };
    const vault = createOpenCodeVault(root, crypto);
    await vault.save(key, reserved);
    await expect(vault.save(key, {
      ...dispatched,
      messages: [{ ...user, sentContext:[{kind:"workspace-file",path:"elsewhere.md"}] }],
    })).rejects.toThrow();
    await vault.save(key, dispatched);
    expect(await readFile(entry, "utf8")).not.toContain(nativeContext[1].text);
    const cold = createOpenCodeVault(root, crypto);
    expect((await cold.load(key))?.messages[0]).toEqual(user);
    await expect(cold.save(key, {
      ...dispatched,
      messages: [{ ...user, sentContext:[nativeContext[0]] }],
    })).rejects.toThrow();
    expect((await cold.load(key))?.messages[0]).toEqual(user);
  }));

it("preserves the previously committed SQLite while preparing or failing; a new send keeps the previous error row", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    await checkpoint(vault);
    await vault.save(key, done);
    const prepared = {
      ...preparedFirst,
      sessionId: sid,
      messages: [...done.messages, ...preparedFirst.messages],
    };
    await vault.save(key, prepared);
    expect(await vault.loadNativeProfile(key, sid)).toEqual(profile);
    await expect(vault.nativeCheckpoint(key, sid)).rejects.toThrow();
    const failed = {
      ...refreshFailed,
      sessionId: sid,
      messages: [...done.messages, ...refreshFailed.messages],
    };
    await vault.save(key, failed);
    expect(await vault.loadNativeProfile(key, sid)).toEqual(profile);
    const explicit = {
      ...prepared,
      prepared: { id: retryId },
      messages: [
        ...failed.messages,
        { role: "user" as const, text: "explicit new send" },
      ],
    };
    await vault.save(key, explicit);
    expect((await vault.load(key))?.messages).toEqual(explicit.messages);
    await vault.forgetNativeProfile(key, sid);
    const cold = createOpenCodeVault(root, crypto);
    const tombstone = await cold.load(key);
    expect(tombstone?.interrupted).toBe(true);
    expect(tombstone?.prepared).toBeUndefined();
    await expect(cold.loadNativeProfile(key, sid)).rejects.toThrow();
    await cold.save(key, blank(1));
    expect(await cold.load(key)).toEqual(blank(1));
  }));

it("rejects unsafe prepared paths and refuses to turn a stopped request back into Retry", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    for (const selectedFile of [
      "../secret",
      "/tmp/outside",
      ".goga/profiles/token.yml",
      ".env",
    ])
      await expect(
        vault.save(key, {
          ...preparedFirst,
          prepared: { id: prepareId, selectedFile },
        }),
      ).rejects.toThrow();
    await vault.save(key, preparedFirst);
    await expect(
      vault.save(key, {
        ...refreshFailed,
        messages: [
          ...preparedFirst.messages,
          { role: "assistant", text: "forged success" },
        ],
      }),
    ).rejects.toThrow();
    await expect(
      vault.save(key, {
        ...refreshFailed,
        messages: [
          ...preparedFirst.messages,
          {
            role: "assistant",
            text: "not pre-dispatch",
            nativeFailure: "refresh",
            toolActivity: [{ id: 1, name: "patch", state: "completed" }],
          },
        ],
      }),
    ).rejects.toThrow();
    const stopped: Snapshot = {
      ...refreshFailed,
      messages: [
        ...preparedFirst.messages,
        { role: "assistant", text: "stopped", nativeInterruption: "stopped" },
      ],
    };
    await vault.save(key, stopped);
    await expect(
      vault.save(key, {
        ...preparedFirst,
        prepared: { ...preparedFirst.prepared!, id: retryId },
      }),
    ).rejects.toThrow();
  }));

it("atomically parks a stock question and lets one durable answer claim reuse its committed checkpoint", async () =>
  home(async (root, file) => {
    const vault = createOpenCodeVault(root, crypto);
    const waitingQuestion = {
      id: "efe70393-48d4-4bd3-ad07-444a28ada5c3", formId: "frm_saved_fixture", toolCallId: "tool_1",
      spec: { prompt: "Which review policy?", mode: "text" as const, options: [], allowCustom: true },
      messageIndex: 1, effects: ["a".repeat(64)],
    };
    const parked: Snapshot = {...done, waitingQuestion};
    await vault.save(key, first);
    await expect(vault.save(key, parked)).rejects.toThrow();
    const lease = await vault.nativeCheckpoint(key, sid);
    await vault.stageNativeProfile(key, sid, lease, profile);
    await vault.save(key, parked);
    const again = createOpenCodeVault(root, crypto);
    expect(await again.load(key)).toEqual(parked);
    expect(await again.loadNativeProfile(key,sid)).toEqual(profile);
    expect(await readFile(file,"utf8")).not.toContain("Which review policy?");
    const ready: Snapshot = {...parked,waitingQuestion:{...waitingQuestion,
      answer:{action:"accept",text:"Use review"}},messages:[parked.messages[0],{
        ...parked.messages[1],questionExchanges:[{prompt:waitingQuestion.spec.prompt,context:"",answer:"Use review"}],
      }]};
    await again.save(key,ready);
    const claimed: Snapshot = {...ready,waitingQuestion:{...ready.waitingQuestion!,claimed:true}};
    await again.save(key,claimed);
    await expect(again.save(key,ready)).rejects.toThrow();
    await expect(again.save(key,{...claimed,interrupted:true,messages:done.messages})).rejects.toThrow();
    expect(await again.loadNativeProfile(key,sid)).toEqual(profile);
    await again.save(key,{...claimed,interrupted:true});
    const phase = await again.nativeCheckpoint(key,sid);
    await again.stageNativeProfile(key,sid,phase,profile);
    const {waitingQuestion:_,...resumed}=claimed;
    await again.save(key,{...resumed,messages:[...claimed.messages,{role:"assistant",text:"native continuation"}]});
    expect((await again.load(key))?.waitingQuestion).toBeUndefined();
  }));

it("settles a stopped claimed question before dispatch without replacing its checkpoint", async () =>
  home(async (root) => {
    const vault = createOpenCodeVault(root, crypto);
    const waitingQuestion = {
      id: "efe70393-48d4-4bd3-ad07-444a28ada5c3", formId: "frm_saved_fixture", toolCallId: "tool_1",
      spec: { prompt: "Continue?", mode: "text" as const, options: [], allowCustom: true },
      messageIndex: 1, effects: ["a".repeat(64)],
    };
    await checkpoint(vault);
    await vault.save(key, { ...done, waitingQuestion });
    const ready: Snapshot = {
      ...done,
      waitingQuestion: { ...waitingQuestion, answer: { action: "decline" } },
      messages: [done.messages[0], { ...done.messages[1],
        questionExchanges: [{ context: "", prompt: waitingQuestion.spec.prompt }],
      }],
    };
    await vault.save(key, ready);
    const stopped: Snapshot = { ...done, messages: [
      ...ready.messages, { role: "assistant", text: "", nativeInterruption: "stopped" },
    ] };
    await expect(vault.save(key, stopped)).rejects.toThrow(); // Not yet claimed.
    const claimed: Snapshot = { ...ready, waitingQuestion: { ...ready.waitingQuestion!, claimed: true } };
    await vault.save(key, claimed);
    await expect(vault.save(key, { ...stopped, messages: [
      ...ready.messages, { role: "assistant", text: "forged successful continuation" },
    ] })).rejects.toThrow();
    await expect(vault.save(key, { ...stopped, messages: [
      ...ready.messages, { role: "assistant", text: "", nativeInterruption: "stopped",
        toolActivity: [{ id: 1, name: "patch", state: "completed" }] },
    ] })).rejects.toThrow();
    await vault.save(key, stopped);
    const reopened = createOpenCodeVault(root, crypto);
    expect(await reopened.load(key)).toEqual(stopped);
    expect(await reopened.loadNativeProfile(key, sid)).toEqual(profile);
    await expect(reopened.save(key, claimed)).rejects.toThrow();
  }));

// Write the authenticated shape an older Desktop produced, not a public
// store.save() path which could still create the retired lane.
async function oldEncryptedRecord(entry: string, state: object) {
  const { protectedKey } = JSON.parse(await readFile(entry,"utf8")) as {protectedKey:string};
  const secret = Buffer.from(crypto.open(protectedKey),"base64");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm",secret,nonce);
  try {
    cipher.setAAD(Buffer.from("goga-desktop:opencode-vault:1:" + key));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(state),"utf8"),cipher.final()]);
    await writeFile(entry,JSON.stringify({version:1,protectedKey,nonce:nonce.toString("base64"),
      tag:cipher.getAuthTag().toString("base64"),ciphertext:ciphertext.toString("base64")}));
  } finally {secret.fill(0);}
}

it.each(["waiting","in-flight","legacy-no-lane"] as const)
  ("retires an old diagnostic turn (%s) without replay, preserving ordinary messages and its committed image", async state =>
  home(async (root,entry) => {
    const vault = createOpenCodeVault(root,crypto);
    await checkpoint(vault);
    await vault.save(key,done);
    const ref = "874fb7e3-3f22-4cc6-8311-a54353c0def1";
    const diagnosticSession = "ses_diagnostic";
    const diagnosticLane = {ref,sessionId:diagnosticSession};
    const interrupted = state === "in-flight";
    const draft = {role:"user" as const,text:"Read this exact saved error"};
    const answer = {role:"assistant" as const,text:"Old diagnostic reply"};
    const messages = [...done.messages,draft,...(interrupted ? [] : [answer])];
    const waitingQuestion = {
      id:"56de5586-8207-4b4d-98d2-de6a3f3b9594",messageIndex:messages.length-1,effects:[],
      diagnosticRef:ref,formId:"frm_diagnostic",toolCallId:"tool_diagnostic",
      spec:{mode:"binary",prompt:"Proceed with the proposal?",options:[],allowCustom:true},
    };
    const shell = {id:1,name:"shell",state:"unknown"} as const;
    await oldEncryptedRecord(entry,{
      chat:{...done,messages,interrupted,
        ...(state!=="legacy-no-lane" && {diagnosticLane}),...(!interrupted && {waitingQuestion})},
      profile:{sessionId:sid,bytes:profile.toString("base64"),state:"committed"},
      ...(state==="waiting" && {diagnosticProfile:{
        sessionId:diagnosticSession,bytes:Buffer.from("old opaque image").toString("base64"),state:"committed",
      }}),
      ...(interrupted && {phase:ref,evidence:[shell]}),
    });
    const migrated = createOpenCodeVault(root,crypto);
    const chat = await migrated.load(key);
    expect(chat).toEqual({...done,messages:[
      ...messages,{role:"assistant",text:"",nativeInterruption:"interrupted",
        ...(interrupted && {toolActivity:[shell]})},
    ]});
    expect(await migrated.loadNativeProfile(key,sid)).toEqual(profile);
    await expect(migrated.loadNativeProfile(key,diagnosticSession)).rejects.toThrow();
    expect(await createOpenCodeVault(root,crypto).load(key)).toEqual(chat);
  }),
);

it("settles only the exact confirmed background Bash in its saved generation without an editable transcript or executable grant",async()=>home(async(root)=>{
  const vault=createOpenCodeVault(root,crypto);await checkpoint(vault);
  const id="afffffff-ffff-4fff-8fff-fffffffffffe", final={id,state:"failed" as const,exitCode:37,output:"exit marker"};
  const row={id:1,name:"shell",state:"completed" as const,background:{id,state:"running" as const}};
  await vault.save(key,{...done,messages:[...first.messages,{role:"assistant",text:"Started",toolActivity:[row]}]});
  expect(await vault.settleBackground!(key,1,final)).toBe(false);
  expect(await vault.settleBackground!(key,0,{...final,id:"afffffff-ffff-4fff-8fff-fffffffffffd"})).toBe(false);
  expect(await vault.settleBackground!(key,0,final)).toBe(true);
  expect(await vault.settleBackground!(key,0,{...final,state:"completed"})).toBe(false);
  expect((await createOpenCodeVault(root,crypto).load(key))?.messages.at(-1)?.toolActivity?.[0]).toEqual({...row,background:final});
  expect(await vault.loadNativeProfile(key,sid)).toEqual(profile);
}));

it("seals only an appended delivered user clarification on the active flight and recovers it without replay",async()=>home(async dir=>{
  const vault=createOpenCodeVault(dir,crypto);
  await vault.save(key,first);
  const correction={id:"steer-one",text:"Check only the test fixture",screenContext:{screen:"processes",view:"yaml"} as const,sentContext:[{kind:"pipeline-catalog" as const}]};
  const updated:Snapshot={...first,messages:[{...first.messages[0]!,followUps:[correction]}]};
  await vault.save(key,updated);
  const flight={sessionId:sid,generation:0,messageCount:1};
  await vault.recordToolEvidence(key,flight,[{id:1,name:"shell",state:"completed"}]);
  await expect(vault.save(key,{...updated,messages:[{...updated.messages[0]!,text:"replaced original"}]})).rejects.toThrow();
  await expect(vault.save(key,{...first})).rejects.toThrow();
  const reopened=createOpenCodeVault(dir,crypto);
  const chat=await reopened.recoverInterrupted(key,flight,{role:"assistant",text:"stopped",nativeInterruption:"stopped"});
  expect(chat.messages[0]).toEqual(updated.messages[0]);
  expect(chat.messages.at(-1)?.toolActivity).toHaveLength(1);
}));

it("settles only the delivery status of a waiting follow-up; restart makes remaining inbox receipts unknown",()=>home(async dir=>{
  const vault=createOpenCodeVault(dir,crypto);await vault.save(key,first);
  const row={id:"one",text:"change the style",delivery:"waiting" as const};
  const second={...row,id:"two",text:"keep it short"};
  const view=(followUps:NonNullable<Snapshot["messages"][number]["followUps"]>):Snapshot=>
    ({...first,messages:[{...first.messages[0]!,followUps}]});
  await vault.save(key,view([row]));await vault.save(key,view([row,second]));
  await expect(vault.save(key,view([{...row,text:"changed",delivery:undefined},second]))).rejects.toThrow();
  const delivered={id:"one",text:row.text};await vault.save(key,view([delivered,second]));
  await expect(vault.save(key,view([row,second]))).rejects.toThrow();
  const reopened=createOpenCodeVault(dir,crypto);
  const chat=await reopened.recoverInterrupted(key,{sessionId:sid,generation:0,messageCount:1},
    {role:"assistant",text:"interrupted",nativeInterruption:"interrupted"});
  expect(chat.messages[0]?.followUps).toEqual([delivered,{...second,delivery:"unknown"}]);
  expect((await createOpenCodeVault(dir,crypto).load(key))?.messages).toEqual(chat.messages);
}));

it("keeps the captured public screen in the encrypted user row, rejects mismatched or forged screen metadata",async()=>home(async dir=>{
  const vault=createOpenCodeVault(dir,crypto);
  const screenContext={screen:"settings",section:"assistants",view:"skills"} as const;
  const draft={...preparedFirst,prepared:{...preparedFirst.prepared!,screenContext},
    messages:[{...preparedFirst.messages[0]!,screenContext}]};
  await expect(vault.save(key,{...draft,messages:[{...draft.messages[0],screenContext:{screen:"home"}}]})).rejects.toThrow();
  const spoof={...screenContext,relatedSkills:["user-spoof"]};
  await expect(vault.save(key,{...draft,messages:[{...draft.messages[0],screenContext:spoof}]})).rejects.toThrow();
  await vault.save(key,draft);
  expect((await createOpenCodeVault(dir,crypto).load(key))?.messages[0]).toEqual(draft.messages[0]);
}));
