import { isAssistantScreenSkillId } from "../../shared/assistant-screen-skill-ids";
import { resolveSkillSlash } from "../../shared/assistant-skill-command";
import { t } from "../../shared/i18n";
import { assistantGitEvidenceAvoids } from "./git-context-evidence";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { isNativeInspectionTool, isAssistantSkillId, type NativeAssistantIssue } from "../../shared/assistant";
import { readOptionalSourceFile, type SourceRootIdentity } from "../project-documents";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";
import { openCodeChatGPTModelGateway, openCodeEndpointGateway } from "./model-gateway";
import { assistantDesktopInstructions } from "./system-prompt";
import { assistantReplyLanguageRule, withConnectionInstructions } from "./connection-instructions";
import { OpenCodeTurnError } from "./opencode-issue";
import type { OpenCodePage } from "./opencode-page-egress";
import { createOpenCodePatchControls } from "./opencode-patch-controls";
import { nativePatchReviewBytes, nativeDirectShellCommandBytes, nativeDirectExecReviewBytes } from "./opencode-patch-limits";
import { escapePatchText } from "./native-patch-display";
import type { OpenCodeRuntimeInput, OpenCodeRuntimeWorker } from "./opencode-runtime";
import { createOpenCodeSdkEgress } from "./opencode-sdk-egress";
import type { PreparedOpenCodeSDKWorker } from "./opencode-sdk-launcher";
import { createOpenCodeSdkShell } from "./opencode-sdk-shell";
import { connectOpenCodeSdkWorker } from "./opencode-sdk-transport";
import { createOpenCodeWorkspacePatchControls } from "./opencode-workspace-patch";
import { assistantDemoEnvironment, assistantDemoInstructions } from "./demo-access";
import { stageOpenCodeWorkspace } from "./opencode-workspace-projection";
import { maxNativeProfileBytes } from "./opencode-vault";
import { isAssistantWorkspacePath, nativeReadActivityArgument, safeWorkspaceToolArgument } from "./workspace-reader";

type DirectWorkspace = NonNullable<OpenCodeRuntimeInput["directWorkspace"]>;
type Options = OpenCodeRuntimeInput & {
  prepare(signal: AbortSignal, directWorkspace?: DirectWorkspace, planShell?: true): Promise<PreparedOpenCodeSDKWorker>;
  inference?: typeof fetch;
  exa?: typeof fetch;
  web?(url: string, signal: AbortSignal): Promise<OpenCodePage>;
};

const snapshotIssue = () => new OpenCodeTurnError({ kind:"checkpoint" });
const workspaceIssue = () => new OpenCodeTurnError({ kind:"workspace" });
const fileHeader = Buffer.from("SQLite format 3\x00");

async function verifyDirectWorkspace(expected: DirectWorkspace) {
  try {
    if (!path.isAbsolute(expected.path) || await realpath(expected.path) !== expected.path)
      throw workspaceIssue();
    const found = await lstat(expected.path,{bigint:true});
    if (!found.isDirectory() || found.dev !== expected.dev || found.ino !== expected.ino)
      throw workspaceIssue();
  } catch { throw workspaceIssue(); }
}

function visibleText(value: unknown, bytes: number): value is string {
  return typeof value === "string" && !!value.trim() && Buffer.byteLength(value) <= bytes &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value.replace(/[\n\t]/g,""));
}

/** Only the file text inside a unified hunk is escaped for display. Headers,
 * paths, and non-unified/vendor metadata keep their existing validation. Hunk
 * counts distinguish a source line starting with '++' from a file header. */
function displayStockDiff(value:unknown):string|undefined {
  if (typeof value!=="string" || !value.trim() || Buffer.byteLength(value)>112*1024 ||
      /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cs}]/u.test(value)) return;
  const lines=value.split("\n");
  let old=0,next=0,escapedHunk=false;
  for(let i=0;i<lines.length;i++) {
    const line=lines[i], prefix=line[0];
    if ((old>0 || next>0) && (prefix==="+" || prefix==="-" || prefix===" ") &&
        (prefix==="+" || old>0) && (prefix==="-" || next>0)) {
      if(prefix!=="+") old--;
      if(prefix!=="-") next--;
      lines[i]=prefix+escapePatchText(line.slice(1));
      if(lines[i]!==line) escapedHunk=true;
      continue;
    }
    if (/[\p{Cf}\p{Zl}\p{Zp}]/u.test(line)) return;
    if (line==="\\ No newline at end of file") continue;
    if(escapedHunk && (old || next)) return;
    const header=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: |$)/.exec(line);
    escapedHunk=false;
    old=header?Number(header[1]??1):0;
    next=header?Number(header[2]??1):0;
    if(!Number.isSafeInteger(old)||!Number.isSafeInteger(next)) return;
  }
  return escapedHunk && (old || next) ? undefined : lines.join("\n");
}

/** Parse the preview produced by stock OpenCode, not a recipe for Desktop to
 * perform. The approving worker, not this adapter, owns the resulting action. */
function stockPermissionPreview(request: RequestPermissionRequest, secrets:readonly string[], workspace:string) {
  const { kind, rawInput:input } = request.toolCall;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const raw = input as Record<string,unknown>;
  if (!Object.hasOwn(raw,"stock") || (raw.stock !== "exec" && Object.keys(raw).length !== 3)) return;
  if (raw.stock === "inspect" && isNativeInspectionTool(raw.name) && raw.name === request.toolCall.title &&
      kind === (raw.name === "read" ? "read" : raw.name === "grep" || raw.name === "glob" ? "search" : "other") &&
      raw.args && typeof raw.args === "object" && !Array.isArray(raw.args)) {
    const args = raw.args as Record<string, unknown>;
    if (raw.name === "skill" && !isAssistantSkillId(args.id)) return;
    const detail = raw.name + "\n" + JSON.stringify(args);
    if (visibleText(detail,16_384)) return {label:raw.name,detail,
      activityArgument: raw.name === "skill" ? String(args.id) :
        raw.name === "read" ? nativeReadActivityArgument(workspace,args.path,secrets) : safeWorkspaceToolArgument(raw.name,args.pattern,secrets)};
  }
  if (kind === "edit" && raw.stock === "edit" && Object.hasOwn(raw,"paths") &&
      Object.hasOwn(raw,"diff") && Array.isArray(raw.paths) && raw.paths.length > 0 &&
      raw.paths.length <= 100 && raw.paths.every(file => visibleText(file,2_048) && !/[\t\n]/.test(file) && !hasAssistantSecret(file,secrets)) &&
      typeof raw.diff==="string") {
    const header=JSON.stringify(raw.paths)+"\n\n";
    const original=header+raw.diff;
    if(hasAssistantSecret(original,secrets)) return;
    const diff=displayStockDiff(raw.diff);
    if(diff===undefined) return;
    const detail = header+diff;
    if (Buffer.byteLength(detail) <= nativePatchReviewBytes) return { label:"stock_edit" as const, detail,
      ...(detail!==original && {identity:original}) };
  }
  if (kind === "execute" && raw.stock === "exec" && Object.hasOwn(raw,"command") &&
      Object.hasOwn(raw,"workdir") && Object.keys(raw).every(key => ["stock","command","workdir","timeout","background"].includes(key)) &&
      visibleText(raw.command,nativeDirectShellCommandBytes) && visibleText(raw.workdir,4_096) &&
      (raw.timeout === undefined || (typeof raw.timeout === "number" && Number.isSafeInteger(raw.timeout) && raw.timeout >= 0)) &&
      (raw.background === undefined || typeof raw.background === "boolean")) {
    const options = {...(raw.timeout !== undefined && {timeout:raw.timeout}),
      ...(raw.background !== undefined && {background:raw.background})};
    const detail = "Working directory: " + JSON.stringify(raw.workdir) +
      (Object.keys(options).length ? "\nShell options: " + JSON.stringify(options) : "") + "\n\n" + raw.command;
    if (Buffer.byteLength(detail) <= nativeDirectExecReviewBytes) return { label:"stock_exec" as const, detail };
  }
}
function validateProfile(bytes: Buffer) {
  if (bytes.length < 512 || bytes.length > maxNativeProfileBytes ||
      !bytes.subarray(0,16).equals(fileHeader) || bytes[18] !== 1 ||
      bytes[19] !== 1 || bytes.readUInt32BE(36) !== 0) throw snapshotIssue();
  const word = bytes.readUInt16BE(16);
  const page = word === 1 ? 65_536 : word;
  if (page < 512 || page > 65_536 || (page & (page - 1)) !== 0 ||
      bytes.readUInt32BE(28) * page !== bytes.length) throw snapshotIssue();
  return bytes;
}

async function snapshot(database: string, root: SourceRootIdentity, signal: AbortSignal) {
  const directory = path.dirname(database);
  const current = await lstat(directory,{bigint:true});
  if (!current.isDirectory() || current.dev !== root.dev || current.ino !== root.ino ||
      await realpath(directory) !== directory) throw snapshotIssue();
  for (const suffix of ["-wal","-shm","-journal"]) {
    const found = await lstat(database + suffix).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    });
    if (found) throw snapshotIssue();
  }
  const descriptor = await open(database,constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await descriptor.stat({bigint:true});
    if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid?.() ?? -1) ||
        before.size > BigInt(maxNativeProfileBytes) || (before.mode & 0o077n) !== 0n)
      throw snapshotIssue();
    const bytes = await descriptor.readFile({signal});
    const after = await descriptor.stat({bigint:true});
    const disk = await lstat(database,{bigint:true});
    if (!disk.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.nlink !== 1n ||
        after.size !== before.size || after.size !== BigInt(bytes.length) || after.mtimeNs !== before.mtimeNs ||
        after.ctimeNs !== before.ctimeNs || disk.ino !== after.ino || disk.dev !== after.dev)
      throw snapshotIssue();
    return validateProfile(bytes);
  } finally { await descriptor.close(); }
}

// Reject retired launch flags even when a stale caller bypasses static types.
const retiredDiagnosticsOptions = (input: Options) =>
  ["diagnosticFocus", "diagnosticRepair", "diagnosticContext", "diagnostics"]
    .some(key => Object.hasOwn(input, key));

/** Bind the stock SDK to the existing Desktop chat, review, model, and transcript owners. */
export async function startOpenCodeSDKChat(input: Options, parent: AbortSignal): Promise<OpenCodeRuntimeWorker> {
  if (input.provider !== undefined || input.directWorkspace !== undefined || input.projectShell !== undefined || input.demoAccess !== undefined ||
      input.applicationDiagnostics !== undefined || retiredDiagnosticsOptions(input)) throw workspaceIssue();
  return startSdkWorker(input,parent);
}

/** Candidate route, selected explicitly in Main. Never retry against a
 * projection and never publish stock edits from a staging directory. */
export async function startDirectOpenCodeSDKChat(input: Options, parent: AbortSignal): Promise<OpenCodeRuntimeWorker> {
  if (!input.directWorkspace || input.workspace !== undefined || input.projectedFile !== undefined ||
      input.shellForProjection !== undefined || input.pipelineInfo !== undefined ||
      (input.plan && input.auto) ||
      (input.demoAccess && (input.plan || input.applicationDiagnostics)) ||
      retiredDiagnosticsOptions(input) ||
      (input.applicationDiagnostics && (input.plan !== true || input.questions || input.auto || input.projectShell)))
    throw workspaceIssue();
  return startSdkWorker(input,parent,Object.freeze({...input.directWorkspace}));
}

async function startSdkWorker(input: Options, parent: AbortSignal, direct?: DirectWorkspace): Promise<OpenCodeRuntimeWorker> {
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const abortWithTurn = () => lifetime.abort(parent.reason);
  if (parent.aborted) abortWithTurn(); else parent.addEventListener("abort",abortWithTurn,{once:true});
  let backgroundCheckpoint = false, ownerClosed = false;
  const liveJobs = new Set<Promise<unknown>>();
  const pendingStops = new Set<Promise<unknown>>();
  const mayRetire = () => {
    if (ownerClosed && !liveJobs.size && !pendingStops.size) void close().catch(()=>{});
  };
  const releases: (()=> void | Promise<void>)[] = [];
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      parent.removeEventListener("abort",abortWithTurn);
      lifetime.abort();
      let failed = false;
      for (const release of releases.reverse()) {
        try { await release(); }
        catch { failed = true; }
      }
      if (failed) throw new OpenCodeTurnError({kind:"worker"});
    })();
  }
  async function owner(active: AbortSignal) {
    active.throwIfAborted();
    signal.throwIfAborted();
    await input.owner();
    if (direct) await verifyDirectWorkspace(direct);
    signal.throwIfAborted();
    active.throwIfAborted();
  }
  try {
    await owner(signal);
    const planShell = !!direct && input.plan === true && input.applicationDiagnostics !== true;
    const lease = direct
      ? planShell ? await input.prepare(signal,direct,true) : await input.prepare(signal,direct)
      : await input.prepare(signal);
    releases.push(() => lease.close());
    signal.throwIfAborted();
    if (direct && lease.workspace !== direct.path) throw workspaceIssue();
    // A missing or mismatched launch policy must never turn Plan into an
    // unrestricted shell. Only this Main-owned lease can attest the policy.
    if ((lease.planShell === true) !== planShell) throw workspaceIssue();
    // Only the launcher's authenticated package bytes qualify. A UI-looking
    // name in a project, user folder or start request is never a screen guide.
    const skills = !direct ? undefined : input.applicationDiagnostics
      ? lease.skills?.filter(entry => isAssistantScreenSkillId(entry.id)) : lease.skills;
    const external = new Map((direct && !input.applicationDiagnostics ? input.externalSkills : [])?.map(s=>[s.name,s]));
    if (external.size !== (direct && !input.applicationDiagnostics ? input.externalSkills?.length ?? 0 : 0) ||
        [...external.keys()].some(id=>!isAssistantSkillId(id) || isAssistantScreenSkillId(id) || skills?.some(s=>s.id===id))) throw workspaceIssue();
    // References are stable across pulls; unlike bundled contents, previous approved
    // reads may legitimately differ from the next without invalidating chat history.
    const skillVersions = (skills || external.size) ? new Map([
      ...(skills ?? []).map(entry => [entry.id,entry.sha256] as const),
      ...[...external.keys()].map(id => [id,"live:"+id] as const),
    ]) : undefined;
    const slash = (text:string) => !direct ? undefined :
      resolveSkillSlash(text,(skills??[]).map(s=>s.id),[...external.values()]);
    const workspaceActivitySecrets = [input.token, ...(input.projectShell?.secrets ?? [])].filter(Boolean);
    const previewSecrets = workspaceActivitySecrets.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]);
    // Capture directory identities before the child can write inside them.
    const workspace = await realpath(lease.workspace);
    const dbDirectory = await realpath(path.dirname(lease.database));
    const database = path.join(dbDirectory,path.basename(lease.database));
    const workspaceIdentity = await lstat(workspace,{bigint:true});
    const stateIdentity = await lstat(dbDirectory,{bigint:true});
    if (!workspaceIdentity.isDirectory() || !stateIdentity.isDirectory())
      throw new OpenCodeTurnError({kind:"worker"});
    if (direct) {
      // The live working tree is only the cwd. Session persistence stays in a
      // private lease, never alongside project files or their Git metadata.
      const relative = path.relative(workspace,dbDirectory);
      if (workspace !== direct.path || workspaceIdentity.dev !== direct.dev || workspaceIdentity.ino !== direct.ino ||
          (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)))
        throw workspaceIssue();
    }
    const scope = input.workspace;
    if (scope && input.projectedFile) throw new OpenCodeTurnError({kind:"workspace"});
    const projected = scope && await stageOpenCodeWorkspace({source:scope.source,destination:workspace,owner},signal);
    const eligibleCreation = (relative: string) => isAssistantWorkspacePath(relative) &&
      !!projected?.directories.has(path.dirname(relative));
    const selected = input.projectedFile;
    if (selected) {
      if (!isAssistantWorkspacePath(selected.relative) || Buffer.byteLength(selected.baseText) > 48 * 1024)
        throw new OpenCodeTurnError({kind:"worker"});
      const file = path.join(workspace,selected.relative);
      await mkdir(path.dirname(file),{recursive:true,mode:0o700});
      await writeFile(file,selected.baseText,{flag:"wx",mode:0o600,signal});
    }
    async function readProjection(active: AbortSignal) {
      if (!selected) throw new OpenCodeTurnError({kind:"worker"});
      await owner(active);
      const result = await readOptionalSourceFile(workspace,selected.relative,workspaceIdentity);
      if (!result.exists) throw new OpenCodeTurnError({kind:"worker"});
      await owner(active);
      return result.text;
    }
    const patch = input.plan === true ? undefined : (scope && projected ? createOpenCodeWorkspacePatchControls({
      async read(relative, active) {
        if (!projected.files.has(relative) && !(scope.create && eligibleCreation(relative))) return;
        await owner(active);
        const file = await readOptionalSourceFile(workspace,relative,workspaceIdentity);
        await owner(active);
        return file.exists ? file.text : undefined;
      },
      project:scope.project,
      async create(relative, text, active) {
        if (eligibleCreation(relative)) return scope.create?.(relative,text,active);
      },
      owner:() => owner(signal),
    },signal) : selected && createOpenCodePatchControls({
      relative:selected.relative, read:readProjection,
      check:() => owner(signal),
      approve:selected.prepare.bind(selected),
    },signal));
    const scopedShell = selected && input.shellForProjection?.(Object.freeze({
      relative:selected.relative, read:readProjection,
    }));
    if (input.nativeState) {
      if (!/^ses_[A-Za-z0-9_-]{8,128}$/.test(input.nativeState.sessionId)) throw snapshotIssue();
      await writeFile(database,validateProfile(input.nativeState.bytes),{flag:"wx",mode:0o600,signal});
    }
    let sessionId: string | undefined;
    let promptActive = false;
    let endTurnEgress: (() => void) | undefined;
    let rejectPrompt: ((error: OpenCodeTurnError)=>void) | undefined;
    let terminalFailure: OpenCodeTurnError | undefined;
    // A chat with no project cannot use workspace or web tools.
    const exa = input.applicationDiagnostics ? undefined : input.exa;
    const web = !input.applicationDiagnostics && (direct || exa) ? input.web : undefined;
    if (input.provider !== undefined && !direct) throw workspaceIssue();
    const chatCompletions = input.provider !== undefined && input.provider.kind !== "codex";
    const gatewayFactory = input.provider
      ? openCodeEndpointGateway.bind(null,input.model,input.provider) : openCodeChatGPTModelGateway.bind(null,input.model);
    const gateway = await gatewayFactory(input.token,signal,input.inference,
      async active => {
        await owner(active);
        await patch?.beforeFollowUp(active);
        await owner(active);
      }, issue => {
        if (!promptActive || signal.aborted || terminalFailure) return;
        terminalFailure = new OpenCodeTurnError(issue);
        rejectPrompt?.(terminalFailure);
      }, {
        native:true,
        ...(direct && {direct:true as const}),
        ...(planShell && {planShell:true as const}),
        ...(skillVersions && {skills:skillVersions}),
        ...(input.questions === true && {questions:true}),
        ...(input.plan === true && {plan:true}),
      });
    releases.push(() => gateway.close());
    const shellWorkspace = projected && {path:workspace,dev:workspaceIdentity.dev,ino:workspaceIdentity.ino};
    // --info can run launcher hooks and Docker; it is not local read-only Bash.
    const pipelineInfo = direct || input.plan === true ? undefined : input.pipelineInfo;
    const shell = !direct && lease.shellSocket && (pipelineInfo || scopedShell || shellWorkspace)
      ? await createOpenCodeSdkShell({socket:lease.shellSocket,lifetime:signal,owner,
        sessionId:() => sessionId,pipelineInfo,scoped:scopedShell,workspace:shellWorkspace,
        ...(lease.ripgrep && {ripgrep:lease.ripgrep})})
      : undefined;
    if (shell) releases.push(() => shell.close());
    const egress = createOpenCodeSdkEgress({
      sessionId:() => sessionId,owner,exa,web, webSource:direct ? "reviewed-url" : "search-result",
      ...(chatCompletions && {modelProtocol:"chat-completions" as const}),
      secrets:workspaceActivitySecrets,
      model(body,active) {
        return globalThis.fetch(gateway.endpoint + (chatCompletions ? "/chat/completions" : "/responses"),{
          method:"POST",body,signal:active,redirect:"error",
          headers:{"content-type":"application/json",authorization:"Bearer " + gateway.token},
        });
      },
    });
    await owner(signal);
    const child = lease.launch(shell && lease.shellSocket ? {shell:{socket:lease.shellSocket}} : undefined);
    const exited = new Promise<boolean>(resolve => {
      child.once("close",(code,by) => resolve(code === 0 && by === null));
      child.once("error",() => resolve(false));
    });
    // The sealed SDK appends this host-owned block to its system channel,
    // not the user message. Preserve each harness's own tool/mode policy.
    const codex = !input.provider || input.provider.kind === "codex";
    const baseInstructions = codex ? assistantDesktopInstructions : direct ? "" : assistantReplyLanguageRule;
    const connectionInstructions = withConnectionInstructions(baseInstructions, input.systemPrompt);
    const session = await connectOpenCodeSdkWorker(child,{
      type:"start",model:input.model,...(chatCompletions && {modelProtocol:"chat-completions" as const}),shell:direct ? input.plan !== true || planShell : !!shell,exa:!!exa,web:!!web,
      ...(direct && {direct:true as const}),
      ...(planShell && {planShell:true as const}),
      ...(direct && !input.applicationDiagnostics && input.projectShell && {projectShell:input.projectShell}),
      ...(input.demoAccess && {demo: {
        env: assistantDemoEnvironment(input.demoAccess),
        instructions: assistantDemoInstructions(input.demoAccess),
      }}),
      ...(direct && input.auto === true && {auto:true as const}),
      ...(input.applicationDiagnostics && {applicationDiagnostics:true as const}),
      ...(skills && {skills:skills.map(({relatedSources: _relatedSources,...entry}) => ({
        ...entry, ...(isAssistantScreenSkillId(entry.id) && {screenHelp:true as const}),
      }))}),
      ...(external.size > 0 && {externalSkills:[...external.values()].map(s=>({id:s.name,
        description:JSON.stringify({folder:s.folderName,skill:s.skillName})}))}),
      ...(connectionInstructions && {connectionInstructions}),
      ...(input.nativeState && {resumeSessionId:input.nativeState.sessionId}),
      ...(selected && {selectedFile:selected.relative}),
      ...(projected && {workspaceTools:true}),
      ...(input.questions === true && {questions:true as const}),
      ...(input.plan === true && {plan:true as const}),
      ...(shell && pipelineInfo && {pipelineInfo:true as const}),
      ...(input.contextWindowTokens !== undefined && {contextWindowTokens:input.contextWindowTokens}),
    },{ signal,fetch:egress.fetch,revalidate:owner,
      requestedSkill:text=>{
        const match=slash(text);
        if(match?.kind!=="match")return;
        return {id:match.id,notLoaded:t("assistantErrors.skillSlashNotLoaded",{
          command:maskAssistantSecrets(text.trimStart().split(/\s/,1)[0]!,previewSecrets)})};
      },externalSkill:async(id,active)=>{
      await owner(active);
      const ref=external.get(id);
      if(!ref)throw workspaceIssue();
      const content=await ref.read();
      await owner(active);
      return content;
    } });
    sessionId = session.sessionId;
    await owner(signal);
    return {
      ambiguousSkillCommand(text) {
        const match=slash(text);
        if(match?.kind==="ambiguous") return t("assistantErrors.skillSlashAmbiguous",{
          commands:maskAssistantSecrets(match.commands.join(", "),previewSecrets)});
      },
      acceptsGitEvidence: item => assistantGitEvidenceAvoids(item, workspaceActivitySecrets),
      ...(skills && {relatedSkillIds: (kind) => skills.flatMap(entry =>
        entry.relatedSources?.includes(kind) ? [entry.id] : [])}),
      session:{
        sessionId:session.sessionId,
        async cancel() {
          // Revoke network/approvals before aborting a detached shell carrier:
          // it may return an error to OpenCode as the socket closes.
          promptActive = false;
          endTurnEgress?.();
          const cancelled = session.cancel();
          await Promise.all([cancelled,shell?.close()]);
        },
        async prompt(content,callbacks) {
          await owner(signal);
          const endEgress = egress.begin();
          endTurnEgress = endEgress;
          promptActive = true;
          const failed = new Promise<never>((_,reject) => { rejectPrompt = reject; });
          try {
            return await Promise.race([session.prompt(content,{
              ...callbacks,
              backgroundTask(job) {
                liveJobs.add(job.result);
                // A stop acknowledgement is sent by the worker after it
                // signals the process. Do not synchronously kill its transport.
                void job.result.finally(() => {
                  liveJobs.delete(job.result);
                  mayRetire();
                });
                const stop = () => {
                  const ack = job.stop();
                  pendingStops.add(ack);
                  void ack.finally(() => {pendingStops.delete(ack); mayRetire();});
                  return ack;
                };
                if (callbacks?.backgroundTask) callbacks.backgroundTask({...job,stop,result:job.result.then(value=>{
                  if (!value.output) return value;
                  const masked = maskAssistantSecrets(value.output,previewSecrets);
                  const bytes = Buffer.from(masked);
                  return {...value,output:new TextDecoder().decode(bytes.subarray(0,2048),{stream:true}),
                    ...(bytes.length>2048 && {truncated:true as const})};
                })});
                else void stop();
              },
              workspaceActivity({ callId, name, state, argument }) {
                const safe = safeWorkspaceToolArgument(name, argument, workspaceActivitySecrets);
                callbacks?.workspaceActivity?.({ callId, name, state, ...(safe === undefined ? {} : { argument: safe }) });
              },
              update(notice) {
                const publish = () => callbacks?.update?.(notice);
                if (!patch?.update(notice,session.sessionId)) { publish(); return; }
                void patch.beforeFollowUp(signal).then(publish,() => {
                  if (notice.update.sessionUpdate === "tool_call_update")
                    callbacks?.update?.({...notice,update:{...notice.update,status:"failed"}});
                });
              },
            }).then(async reply => {
              await owner(signal);
              await patch?.beforeFollowUp(signal);
              return reply;
            }),failed]);
          } catch (error) {
            const cause = terminalFailure ?? error;
            const issue: NativeAssistantIssue = cause instanceof OpenCodeTurnError ? cause.issue : {kind:"worker"};
            if (["worker","relay","acpTransport","acpProtocol","acpRequest"].includes(issue.kind))
              throw new OpenCodeTurnError({...issue,...gateway.openCodeTrace()});
            throw cause;
          } finally {
            promptActive = false;
            rejectPrompt = undefined;
            endTurnEgress = undefined;
            endEgress();
          }
        },
      },
      takePipelineInfoReceipt:(id) => shell?.takePipelineInfoReceipt(id),
      async qualifyPermission(request) {
        if (!promptActive || signal.aborted || request.sessionId !== sessionId) return;
        if (direct && (request.toolCall.kind === "edit" || request.toolCall.kind === "execute" || isNativeInspectionTool(request.toolCall.title))) {
          const preview = stockPermissionPreview(request,previewSecrets,workspace);
          // A review must show the exact action; presenting only masked input
          // would approve changes/commands the user did not see.
          if (!preview || hasAssistantSecret(preview.detail, previewSecrets) ||
              (input.plan === true && !(preview.label === "skill" && external.has(preview.activityArgument ?? "")) &&
                (!planShell || preview.label !== "stock_exec"))) return;
          await owner(signal);
          let activated = false;
          return {
            detail:preview.detail,
            ...(preview.label==="stock_edit" && preview.identity && {identity:preview.identity}),
            ...(planShell && preview.label === "stock_exec" ? {label:"stock_plan_exec" as const,local:true as const} :
              isNativeInspectionTool(preview.label) ? {label:preview.label,activityArgument:preview.activityArgument} :
              {label:preview.label,mutates:true as const}),
            async prepare(active: AbortSignal) {
              await owner(active);
              if (!promptActive || activated) return false as const;
              return { activate() {
                signal.throwIfAborted();
                active.throwIfAborted();
                if (!promptActive || activated) throw workspaceIssue();
                // The transport just revalidated this owner. Only allowing the
                // original pending SDK permission has a side effect, no Main write.
                activated = true;
              } };
            },
          };
        }
        if (request.toolCall.kind === "edit") return patch?.qualify(request,session.sessionId);
        await patch?.beforeFollowUp(signal);
        if (request.toolCall.kind === "execute") return shell?.qualify(request);
        return egress.qualify(request);
      },
      async captureNativeState(active) {
        const capture = AbortSignal.any([signal,active]);
        await owner(capture);
        try {
          const background = await session.checkpoint();
          if (background) {
            await owner(capture);
            const bytes = await snapshot(database+".conversation",stateIdentity,capture);
            await owner(capture);
            // Only job observation/stop remains after this point. The
            // completed turn's abort must not own the approved process.
            parent.removeEventListener("abort",abortWithTurn);
            backgroundCheckpoint = true;
            gateway.close(); // The only remaining capability is observation/stop of an already approved job.
            return bytes;
          }
          if (!(await Promise.race([exited,new Promise<false>(resolve => {
            const timer = setTimeout(() => resolve(false),4_000);
            timer.unref();
            void exited.then(() => clearTimeout(timer));
          })]))) throw snapshotIssue();
          await owner(capture);
          const bytes = await snapshot(database,stateIdentity,capture);
          await owner(capture);
          return bytes;
        } catch { throw snapshotIssue(); }
      },
      async close() {
        ownerClosed = true;
        if (!backgroundCheckpoint || (!liveJobs.size && !pendingStops.size)) await close();
      },
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
