// Smoke process only; never imported into the application. Model I/O alone
// uses a local Messages responder. ACP, permissions, tools, the Account shell
// prefix, and the packaged host's persistence all remain their stock versions.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import path from "node:path";

export async function localAccountModel({root, home, config, entry, respond, expectedSessions = 1, allowModelLookup = false}) {
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
  assert.match(path.basename(root), /^goga-claude-packaged-contract-[A-Za-z0-9]{6}$/);
  assert.equal(process.env.HOME, home);
  assert.equal(home,path.join(root,"app-home"));
  assert.equal(config,path.join(root,"account"));
  // The caller derives this upper bound from the scenarios it will actually
  // run; every spawned native process is still checked against that number.
  assert.ok(Number.isSafeInteger(expectedSessions) && expectedSessions>0);
  const token = randomUUID();
  let rejectedProxyAttempts = 0;
  const http = createServer(async (req,res) => {
    try {
      const resource = new URL(req.url, "http://127.0.0.1").pathname;
      assert.equal(req.method,"POST");
      assert.equal(req.headers.host,"127.0.0.1:"+http.address().port);
      assert.ok(["/v1/messages", "/v1/messages/count_tokens"].includes(resource));
      const key = req.headers["x-api-key"], bearer = req.headers.authorization;
      assert.ok((key === token || bearer === "Bearer "+token) &&
        (key === undefined || key === token) && (bearer === undefined || bearer === "Bearer "+token) &&
        req.headers.cookie === undefined, "Only the disposable model identity may reach this fixture");
      const chunks = [];
      let size = 0;
      for await (const c of req) { size += c.length; assert.ok(size < 8*1024*1024); chunks.push(c); }
      const response = resource.endsWith("/count_tokens") ? Response.json({input_tokens:42})
        : await respond(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(response.status,Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch { res.writeHead(400); res.end(); }
  });
  // No forwarding, DNS, upstream credentials or HTTP CONNECT.
  http.on("connect", (_req,socket) => { rejectedProxyAttempts++; socket.destroy(); });
  const ready = once(http,"listening"); http.listen(0,"127.0.0.1"); await ready;
  const address = "http://127.0.0.1:"+http.address().port;
  const original = childProcess.spawn;
  let starts = 0, acknowledgements = 0;
  function spawn(executable, args, options) {
    const env = options?.env;
    // Fail before launch if a regression tries to run Claude outside the empty
    // synthetic identity. Only unrelated host commands (e.g. Git) pass through.
    const candidate = env?.CLAUDE_CONFIG_DIR || env?.CLAUDE_AGENT_ACP_PROTOCOL ||
      ["claude","claude-agent-acp"].includes(path.basename(executable));
    if (!candidate) return original.apply(this,arguments);
    assert.equal(env?.CLAUDE_CONFIG_DIR,config);
    assert.equal(options.env.HOME,home);
    assert.equal(executable,entry);
    assert.deepEqual(args,[],"Test transport may only route the verified native ACP adapter");
    assert.equal(options.env.CLAUDE_AGENT_ACP_PROTOCOL,"v1");
    const scratch = path.relative(path.join(root,"app-tmp"),options.cwd);
    const catalogProbe = allowModelLookup && /^goga-assistant-[A-Za-z0-9]{6}\/workspace$/.test(scratch) &&
      !options.env.CLAUDE_CODE_SHELL_PREFIX && !options.env.GOGA_CLAUDE_STOCK_SHELL;
    assert.ok(catalogProbe || options.env.CLAUDE_CODE_SHELL_PREFIX && options.env.GOGA_CLAUDE_STOCK_SHELL,
      "Account model substitution must not select Custom shell policy");
    assert.ok(!options.env.ANTHROPIC_API_KEY && !options.env.ANTHROPIC_AUTH_TOKEN && !options.env.ANTHROPIC_BASE_URL &&
      !options.env.CLAUDE_CODE_OAUTH_TOKEN && !options.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN);
    assert.equal(options.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,"1");
    assert.equal(options.env.XDG_CONFIG_HOME,config);
    assert.ok(catalogProbe || ++starts<=expectedSessions,"Unexpected additional Account process");
    return original.call(this, executable, args, {
      ...options, env: { ...options.env, ANTHROPIC_BASE_URL:address, ANTHROPIC_API_KEY:token,
        HTTPS_PROXY:address, HTTP_PROXY:address, NO_PROXY:"127.0.0.1,localhost",
        CFFIXED_USER_HOME:home },
    });
  }
  childProcess.spawn = spawn;
  syncBuiltinESMExports();
  return {
    assertRouted() { assert.equal(++acknowledgements,starts,"Refusing to start inference without the isolated Account fixture"); },
    async close() {
      assert.equal(childProcess.spawn,spawn); childProcess.spawn=original; syncBuiltinESMExports();
      http.closeAllConnections();
      await new Promise(resolve=>http.close(resolve));
      assert.equal(rejectedProxyAttempts,0,"Native code attempted an external HTTPS connection");
    },
  };
}
