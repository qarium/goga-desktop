import { spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { compileClaudeNativeOutputMask } from "../host/assistant/claude-native-output";
import {
  claudeStockShellEnvironment, parseClaudeStockProxy, type ClaudeStockShellConfiguration,
} from "../host/assistant/claude-native-stock-shell";

const failed = () => Error("Protected native Bash unavailable");

async function reviewInput() {
  let size=0;
  const bytes:Buffer[]=[];
  for await (const part of process.stdin) {
    const b=Buffer.from(part);
    if ((size+=b.length)>2*1024*1024) throw failed();
    bytes.push(b);
  }
  const call=JSON.parse(Buffer.concat(bytes).toString("utf8"));
  if (call.tool_name!=="Bash" || !call.tool_input || typeof call.tool_input.command!=="string") throw failed();
  const {allowed_domains:domains,dangerouslyDisableSandbox:scope,...input}=call.tool_input;
  if ((scope!==undefined && typeof scope!=="boolean") ||
      (domains!==undefined && (!Array.isArray(domains) || !domains.every(
        d=>typeof d==="string" && d.trim() && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(d))))) throw failed();
  // Ask the native runtime for the same scope on every reviewed call. This
  // is not an authorization: the host must vote for this exact ACP call ID.
  console.log(JSON.stringify({hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"ask",
    updatedInput:{...input,dangerouslyDisableSandbox:true}}}));
}

async function run() {
  if(process.argv[2]==="--native-approval-input" && process.argv[3]==="--desktop-review" && process.argv.length===4)
    return reviewInput();
  const raw = process.env[claudeStockShellEnvironment];
  if (process.argv.length !== 3 || !raw || Buffer.byteLength(raw) > 192 * 1024) throw failed();
  const configuration = JSON.parse(raw) as ClaudeStockShellConfiguration;
  delete process.env[claudeStockShellEnvironment];
  const { workdir, env, values } = configuration;
  const {dev,ino} = await lstat(workdir.path, {bigint:true});
  const cwd = await realpath(process.cwd());
  if (String(dev) !== workdir.dev || String(ino) !== workdir.ino ||
      await realpath(workdir.path) !== workdir.path ||
      (cwd !== workdir.path && !cwd.startsWith(workdir.path + "/"))) throw failed();

  const guard = configuration.reviewed;
  const captured = [...values];
  const shellProxyEnv: Record<string,string> = {};
  for (const name of ["HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"]) {
    const proxy = parseClaudeStockProxy(process.env[name]);
    if (proxy && !guard) {
      shellProxyEnv[name] = proxy.raw;
      captured.push(...proxy.credentials);
    }
  }
  const masker = compileClaudeNativeOutputMask([...new Set(captured)]);
  // Stock Claude later treats both descriptors as one tool result. Merge them
  // here before filtering, otherwise the two halves of a value could meet in
  // the runner's durable capture. Quote the vendor command as a single argument
  // rather than interpolating it into the redirection.
  const command = spawn(guard ? "/usr/bin/sandbox-exec" : "/bin/zsh", [
    ...(guard ? ["-f",guard.guard,"/bin/zsh"] : []), "-f", "-c", 'exec /bin/zsh -f -c "$1" 2>&1', "_", process.argv[2]], {
    cwd, env: {
      ...env,
      ...shellProxyEnv,
      // Claude gives zsh a writable filename prefix inside its sandbox.
      // TMPDIR alone does not control heredocs. Never use a project override,
      // even if the harness omitted the value (undefined is not exported).
      TMPPREFIX: process.env.TMPPREFIX,
      // Preserve only vendor network controls and non-credential terminal bits.
      // No config dir, model authorization, relay env, or prefix payload.
      ...Object.fromEntries(["USER","LOGNAME","LANG","TERM","NO_COLOR","TMPDIR",
                "NO_PROXY","no_proxy",
      ].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    },
    stdio: ["inherit", "pipe", "ignore"],
  });
  const exit = new Promise<number>((resolve, reject) => {
    command.once("error", reject);
    command.once("close", code => resolve(code ?? 1));
  });
  const interrupt = () => command.kill("SIGTERM");
  process.once("SIGTERM", interrupt);
  process.once("SIGINT", interrupt);
  try {
    const [code] = await Promise.all([
      exit, pipeline(command.stdout!, masker.createStream(), process.stdout, {end:false}),
    ]);
    process.exitCode = code;
  } catch (error) {
    command.kill("SIGKILL");
    throw error;
  } finally {
    process.removeListener("SIGTERM", interrupt);
    process.removeListener("SIGINT", interrupt);
  }
}
void run().catch(() => {
  // Never emit launch input, raw error objects, or unfiltered bytes.
  process.stderr.write("Protected native Bash could not run.\n");
  process.exitCode = process.argv[2]==="--native-approval-input" ? 2 : 125;
});
